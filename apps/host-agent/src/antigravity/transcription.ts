import { RuntimeError } from '@codex-manage/codex-adapter';
import type { VoiceTranscriber } from '../voice-transcriptions.js';

export const ANTIGRAVITY_VOICE_PROVIDER_ID = 'antigravity-native' as const;

/**
 * Antigravity native transcription boundary.
 *
 * Antigravity 2.39.0 desktop dictation uses LanguageServerService
 * StreamAudioTranscription -> SendAudioChunk -> EndAudioSession (16 kHz PCM16 LE).
 * Until an officially supported Sidecar admission contract is verified, this
 * transcriber explicitly reports unavailable and NEVER borrows Codex credentials
 * or submits chat turns.
 */
export class AntigravityTranscription implements VoiceTranscriber {
  async readiness() {
    return {
      available: false,
      reason: 'Antigravity 电脑端原生转写尚未获得 Sidecar 正式接口准入，请使用手机本地听写。',
      principal: null,
    };
  }

  async transcribe(): Promise<string> {
    throw new RuntimeError(
      503,
      'Antigravity 电脑端原生转写尚未开放，请使用手机本地听写；原录音未提交。',
      'ANTIGRAVITY_TRANSCRIPTION_UNSUPPORTED',
    );
  }
}
