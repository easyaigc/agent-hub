import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { ReadPosition, ThreadReadState } from '@codex-manage/protocol';
import {
  type AntigravityChatMessage,
  type Binding,
  BridgeError,
  putObject,
  readObject,
} from './bridge.js';

interface StoredThreadReadRecord {
  latest: ReadPosition;
  history: ReadPosition[];
  readers: Record<string, ReadPosition>;
}

interface StoredReadStateFile {
  version: 1;
  targetKey: string;
  threads: Record<string, StoredThreadReadRecord>;
}

const READER_ID_PATTERN = /^[a-f0-9]{64}$/;

export function computeContentVersion(
  message: Pick<AntigravityChatMessage, 'id' | 'text' | 'status'>,
): string {
  const hash = createHash('sha256');
  for (const part of [message.id, message.text, message.status]) {
    const bytes = Buffer.from(part, 'utf8');
    hash.update(String(bytes.length) + ':');
    hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export class AntigravityReadStateStore {
  private readonly file: string;

  constructor(
    binding: Binding,
    private readonly targetKey: string,
  ) {
    this.file = join(binding.directory, 'read-state.json');
  }

  private load(): StoredReadStateFile {
    const existing = readObject<StoredReadStateFile>(this.file);
    if (
      existing &&
      existing.version === 1 &&
      existing.targetKey === this.targetKey &&
      existing.threads &&
      typeof existing.threads === 'object'
    ) {
      return existing;
    }
    return { version: 1, targetKey: this.targetKey, threads: {} };
  }

  private save(state: StoredReadStateFile) {
    putObject(this.file, state);
  }

  /**
   * Observes the latest assistant message in a conversation, advancing revision
   * monotonically whenever messageId or contentVersion changes.
   */
  observeMessages(
    conversationId: string,
    messages: readonly AntigravityChatMessage[],
    readerId?: string,
  ): ThreadReadState | undefined {
    const latestAssistant = [...messages]
      .reverse()
      .find((msg) => msg.role === 'assistant' && msg.kind === 'agentMessage');
    if (!latestAssistant) return this.project(conversationId, readerId);

    const contentVersion = computeContentVersion(latestAssistant);
    const state = this.load();
    let record = state.threads[conversationId];
    let dirty = false;

    if (!record) {
      const pos: ReadPosition = {
        revision: 1,
        messageId: latestAssistant.id,
        contentVersion,
      };
      record = { latest: pos, history: [pos], readers: {} };
      state.threads[conversationId] = record;
      dirty = true;
    } else if (
      record.latest.messageId !== latestAssistant.id ||
      record.latest.contentVersion !== contentVersion
    ) {
      const pos: ReadPosition = {
        revision: record.latest.revision + 1,
        messageId: latestAssistant.id,
        contentVersion,
      };
      record.latest = pos;
      record.history = [...record.history.slice(-31), pos];
      dirty = true;
    }

    if (dirty) this.save(state);
    return this.buildProjection(record, readerId);
  }

  project(conversationId: string, readerId?: string): ThreadReadState | undefined {
    const state = this.load();
    const record = state.threads[conversationId];
    if (!record) return undefined;
    return this.buildProjection(record, readerId);
  }

  private buildProjection(record: StoredThreadReadRecord, readerId?: string): ThreadReadState {
    if (readerId && READER_ID_PATTERN.test(readerId)) {
      const read = record.readers[readerId];
      return {
        version: 1,
        latest: record.latest,
        readerId,
        ...(read ? { read } : {}),
      };
    }
    return {
      version: 1,
      latest: record.latest,
    };
  }

  acknowledge(
    conversationId: string,
    readerId: string,
    position: ReadPosition,
  ): {
    threadId: string;
    readState: ThreadReadState;
  } {
    if (!READER_ID_PATTERN.test(readerId)) {
      throw new BridgeError(400, 'Invalid readerId');
    }
    const state = this.load();
    const record = state.threads[conversationId];
    if (!record) {
      throw new BridgeError(409, 'No observed read state for this conversation');
    }
    const matched = record.history.find(
      (entry) =>
        entry.revision === position.revision &&
        entry.messageId === position.messageId &&
        entry.contentVersion === position.contentVersion,
    );
    if (!matched) {
      throw new BridgeError(409, 'Read position does not match observed conversation revision');
    }
    const existingRead = record.readers[readerId];
    if (!existingRead || position.revision > existingRead.revision) {
      record.readers[readerId] = matched;
      this.save(state);
    } else if (
      existingRead.revision === position.revision &&
      (existingRead.messageId !== position.messageId ||
        existingRead.contentVersion !== position.contentVersion)
    ) {
      throw new BridgeError(409, 'Conflicting read position for same revision');
    }
    return {
      threadId: conversationId,
      readState: this.buildProjection(record, readerId),
    };
  }
}
