import type { CheckedCriterion } from '../store/task-store.js';

export type Verdict = 'merge' | 'review' | 'reject';
export type VerdictReason = 'incomplete' | 'failed' | 'unverified' | 'disputed' | 'weakened' | 'tampered' | 'unknown-commits' | 'no-changes' | 'all-passed';

export interface ConclusionInput {
  /** 流程是否正常走完。 */
  finished: boolean;
  criteria: Pick<CheckedCriterion, 'status'>[];
  weakenedTests: number;
  /** 测试员改动过已有文件（已还原）。 */
  tampered: boolean;
  /** 任务分支上不是由程序创建的提交。 */
  unknownCommits: number;
  commits: number;
}

/** 结论完全由规则决定，模型不参与。规则按严重程度排列，命中第一条即返回。 */
export function conclude(input: ConclusionInput): { verdict: Verdict; reason: VerdictReason } {
  const { criteria } = input;
  if (criteria.some(c => c.status === 'failed')) return { verdict: 'reject', reason: 'failed' };
  if (!input.finished) return { verdict: 'reject', reason: 'incomplete' };
  if (input.weakenedTests > 0) return { verdict: 'review', reason: 'weakened' };
  if (criteria.some(c => c.status === 'disputed')) return { verdict: 'review', reason: 'disputed' };
  if (criteria.length === 0 || criteria.some(c => c.status !== 'passed')) return { verdict: 'review', reason: 'unverified' };
  if (input.unknownCommits > 0) return { verdict: 'review', reason: 'unknown-commits' };
  if (input.tampered) return { verdict: 'review', reason: 'tampered' };
  if (input.commits === 0) return { verdict: 'review', reason: 'no-changes' };
  return { verdict: 'merge', reason: 'all-passed' };
}
