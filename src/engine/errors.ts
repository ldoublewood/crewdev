export type CrewErrorCode =
  | 'NOT_A_GIT_REPO'
  | 'CONFIG_MISSING'
  | 'CONFIG_INVALID'
  | 'CONFIG_EXISTS'
  | 'MODEL_UNSUPPORTED'
  | 'API_KEY_MISSING'
  | 'GIT_FAILED'
  | 'WORKTREE_MISSING'
  | 'APPROVAL_NOT_FOUND'
  | 'REPORT_NOT_READY'
  | 'BUDGET_EXHAUSTED'
  /** 用户的总额度用完了，增加后可以继续。 */
  | 'QUOTA_EXHAUSTED'
  | 'MODEL_ERROR'
  /** 沙箱或代码仓库暂时不可用，稍后可以继续。 */
  | 'ENVIRONMENT_ERROR'
  | 'EMPTY_REQUEST'
  | 'TASK_NOT_FOUND'
  | 'TASK_LOCKED'
  | 'TASK_NOT_RESUMABLE'
  | 'STALE_PROMPT'
  | 'INVALID_RESPONSE'
  | 'ROLE_FAILED'
  | 'STORE_CORRUPT';

/** 引擎抛出的可预期错误。界面按 code 显示对应语言的文案，detail 是补充信息。 */
export class CrewError extends Error {
  constructor(
    readonly code: CrewErrorCode,
    readonly detail = '',
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'CrewError';
  }
}
