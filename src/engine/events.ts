import type { Role } from './config/config.js';
import type { UserPrompt } from './prompts.js';

export type DocumentName = 'requirements' | 'design' | 'implementation' | 'verification';

export type EngineEventBody =
  | { type: 'task_created'; request: string }
  | { type: 'role_started'; role: Role; model: string }
  | { type: 'role_retry'; role: Role; attempt: number; reason: string }
  | { type: 'role_finished'; role: Role }
  /** totalTokens 是整个任务到目前为止的累计值，包括中断之前的用量。 */
  | { type: 'usage'; role: Role; inputTokens: number; outputTokens: number; totalTokens: number }
  | { type: 'document_saved'; name: DocumentName; path: string }
  | { type: 'waiting_for_user'; prompt: UserPrompt }
  | { type: 'task_resumed' }
  | { type: 'task_finished'; status: 'completed' | 'rejected' | 'failed'; error?: string };

export type EngineEvent = { taskId: string; at: string } & EngineEventBody;
export type EngineListener = (event: EngineEvent) => void;
