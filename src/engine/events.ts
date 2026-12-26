import type { Role } from './config/config.js';
import type { ApprovalRequest } from './approvals.js';
import type { BudgetStatus } from './budget/budget-guard.js';
import type { Isolation } from './execution/environment.js';
import type { UserPrompt } from './prompts.js';

export type DocumentName = 'requirements' | 'design' | 'implementation' | 'verification';

export type EngineEventBody =
  | { type: 'task_created'; request: string }
  | { type: 'role_started'; role: Role; model: string }
  | { type: 'role_retry'; role: Role; attempt: number; reason: string }
  | { type: 'role_finished'; role: Role }
  /** total 开头的是整个任务的累计值，包括中断之前的用量。费用未知时为 undefined。 */
  | {
      type: 'usage';
      role: Role;
      model: string;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      cost?: number;
      totalTokens: number;
      totalCost?: number;
    }
  | { type: 'worktree_ready'; branch: string; path: string; uncommittedFiles: number }
  | { type: 'environment_ready'; isolation: Isolation }
  | { type: 'step_started'; step: string; title: string; index: number; total: number }
  | { type: 'step_committed'; step: string; commit?: string }
  | { type: 'file_changed'; role: Role; path: string }
  | { type: 'changes_set_aside'; reason: 'interrupted' | 'tester'; ref: string }
  /** 第 0 轮是首次验证，之后每轮先返工再验证。 */
  | { type: 'rework_started'; round: number; maxRounds: number; criteria: string[] }
  | { type: 'recheck_started'; round: number }
  | { type: 'review_finished'; round: number; passed: number; failed: number; unverified: number; disputed: number; defects: number }
  /** 用量达到上限的 80%。 */
  | { type: 'budget_warning'; status: BudgetStatus }
  /** 达到上限，等待 answerBudget。 */
  | { type: 'budget_exceeded'; requestId: string; status: BudgetStatus }
  | { type: 'approval_requested'; request: ApprovalRequest }
  | { type: 'command_started'; role: Role; command: string }
  | { type: 'command_finished'; role: Role; commandId: string; command: string; exitCode: number; durationMs: number }
  | { type: 'command_blocked'; role: Role; commandId: string; command: string; reasons: string[] }
  | { type: 'document_saved'; name: DocumentName; path: string }
  | { type: 'waiting_for_user'; prompt: UserPrompt }
  | { type: 'task_resumed' }
  /** error 表示不是用户中断，而是模型接口出错；任务仍可继续。 */
  | { type: 'task_interrupted'; error?: string }
  | { type: 'task_finished'; status: 'completed' | 'rejected' | 'failed' | 'cancelled'; error?: string; reportPath?: string };

export type EngineEvent = { taskId: string; at: string } & EngineEventBody;
export type EngineListener = (event: EngineEvent) => void;
