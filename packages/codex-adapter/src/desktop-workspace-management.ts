import type { MetadataExecutable } from './desktop-thread-preparer.js';
import type { WorkspaceManagementRequest } from '@codex-manage/protocol';
import { MetadataConnection, MetadataRejection } from './desktop-thread-preparer.js';
import { CodexRuntime, CodexRejection, object, list, string } from './runtime.js';
import type { ProjectCreationRecord } from './desktop-project-creation.js';

type Action = WorkspaceManagementRequest['action'];
/** Fixed catalog mutations only; never resumes a thread or starts a model executor. */
export class DesktopWorkspaceManagement {
  constructor(
    private readonly executable: MetadataExecutable,
    private readonly home: string,
    private readonly sharedWebsocketUrl?: string,
    private readonly sharedWebsocketTokenFile?: string,
  ) {}
  private async connection<T>(
    work: (client: Pick<MetadataConnection, 'rpc'>) => Promise<T>,
  ): Promise<T> {
    if (this.sharedWebsocketUrl) {
      const runtime = new CodexRuntime({
        mode: 'shared-runtime',
        sharedWebsocketUrl: this.sharedWebsocketUrl,
        ...(this.sharedWebsocketTokenFile
          ? { sharedWebsocketTokenFile: this.sharedWebsocketTokenFile }
          : {}),
      });
      runtime.onRequest = (id) => runtime.rejectRequest(id);
      try {
        try {
          await runtime.connect();
        } catch {
          throw new CodexRejection('未能连接官方项目管理接口，操作尚未提交');
        }
        return await work({
          rpc: (method, params) => {
            if (
              ![
                'project/list',
                'project/create',
                'project/delete',
                'thread/list',
                'thread/archive',
              ].includes(method)
            )
              throw new Error('Fixed workspace metadata method required');
            return runtime.call(method, params);
          },
        });
      } finally {
        runtime.close();
      }
    }
    const client = new MetadataConnection(this.executable, this.home, this.home, 'management');
    let result: T | undefined;
    let failure: unknown;
    try {
      try {
        await client.initialize();
      } catch {
        throw new CodexRejection('未能连接官方项目管理接口，操作尚未提交');
      }
      result = await work(client);
    } catch (error) {
      failure = error;
    }
    try {
      if ((await client.close()) !== 0) failure ??= new Error('项目管理进程退出待确认');
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    return result as T;
  }

  async createProject(record: ProjectCreationRecord, beforeWrite: () => void): Promise<string> {
    return this.connection(async (client) => {
      beforeWrite();
      let result;
      try {
        result = await client.rpc('project/create', {
          name: record.name,
          roots: [{ path: record.root }],
          idempotencyKey: record.operationId,
          metadata: {
            'agent-hub:create-operation': record.operationId,
            'agent-hub:host': record.target.hostId,
          },
        });
      } catch (error) {
        if (error instanceof MetadataRejection || error instanceof CodexRejection)
          throw new CodexRejection('官方接口拒绝此次项目创建，请刷新后核对；不会自动重试');
        throw error;
      }
      const id = string(object(result.project).id);
      if (!id) throw new Error('官方项目创建结果缺少项目 ID，结果待确认');
      return id;
    });
  }

  async findCreatedProject(
    record: ProjectCreationRecord,
    allowLaterEdits = false,
  ): Promise<string | undefined> {
    return this.connection(async (client) => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.rpc('project/list', {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        if (!Array.isArray(page.data)) throw new Error('项目列表查询结果无效');
        for (const row of list(page.data)) {
          const project = object(row);
          const metadata = object(project.metadata);
          const marker =
            metadata['agent-hub:create-operation'] === record.operationId &&
            metadata['agent-hub:host'] === record.target.hostId;
          const identified = record.projectId ? project.id === record.projectId : marker;
          if (!identified) continue;
          // A preserved original response ID or exact operation/Host marker
          // identifies the creation. Later edits do not undo that operation.
          if (!allowLaterEdits) {
            const roots = list(project.roots).map((root) => string(object(root).path));
            if (project.name !== record.name || roots.length !== 1 || roots[0] !== record.root)
              throw new Error('官方项目结果与原创建输入不一致，请在电脑核对');
          }
          const id = string(project.id);
          if (!id) throw new Error('官方项目查询缺少项目 ID');
          return id;
        }
        cursor = string(page.nextCursor) || undefined;
        if (cursor && seen.has(cursor)) throw new Error('项目查询分页游标重复');
        if (cursor) seen.add(cursor);
      } while (cursor);
      return undefined;
    });
  }

  async execute(action: Action, id: string, beforeWrite: () => Promise<void>): Promise<void> {
    return this.connection(async (client) => {
      await beforeWrite();
      try {
        await client.rpc(
          action === 'projects:delete' ? 'project/delete' : 'thread/archive',
          action === 'projects:delete' ? { projectId: id } : { threadId: id },
        );
      } catch (error) {
        if (error instanceof MetadataRejection && error.reason === 'active-writer')
          throw new CodexRejection(
            '电脑端拒绝了此次归档：当前连接暂不支持管理桌面已加载的对话，请在桌面端操作。对话未改变。',
          );
        if (error instanceof MetadataRejection || error instanceof CodexRejection)
          throw new CodexRejection('官方接口拒绝此操作，请刷新后核对目标');
        throw error;
      }
    });
  }
  async verify(action: Action, id: string): Promise<boolean> {
    return this.connection(async (client) => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.rpc(
          action === 'projects:delete' ? 'project/list' : 'thread/list',
          {
            limit: 100,
            ...(cursor ? { cursor } : {}),
            ...(action === 'threads:archive'
              ? { archived: true, useStateDbOnly: true, modelProviders: [] }
              : {}),
          },
        );
        if (!Array.isArray(page.data)) throw new Error('项目管理查询结果无效');
        if (list(page.data).some((row) => object(row).id === id))
          return action === 'threads:archive';
        cursor = string(page.nextCursor) || undefined;
        if (cursor && seen.has(cursor)) throw new Error('项目管理分页游标重复');
        if (cursor) seen.add(cursor);
      } while (cursor);
      return action === 'projects:delete';
    });
  }
}
