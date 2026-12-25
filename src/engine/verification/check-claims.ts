import type { Requirements, Verification } from '../documents/schemas.js';
import { evidenceProblem } from '../execution/command-policy.js';
import type { CheckedCriterion, CommandRecord } from '../store/task-store.js';

/** 程序在最终提交上重新执行一条命令的结果。 */
export interface Recheck {
  /** 没有执行时为空，例如用户没有同意。 */
  record?: CommandRecord;
  /** 命令修改了已有文件，结果不可信。 */
  modifiedFiles: string[];
}

export interface CheckInput {
  requirements: Requirements;
  claims: Verification;
  commands: CommandRecord[];
  round: number;
  recheck: (original: CommandRecord) => Promise<Recheck>;
}

/**
 * 核对测试员的结论。模型说“通过”不算数，必须同时满足：
 * 引用的命令确实由测试员在本轮执行过；退出码能说明问题；程序在最终提交上重新执行也成功。
 */
export async function checkClaims(input: CheckInput): Promise<CheckedCriterion[]> {
  const rechecked = new Map<string, Recheck>();
  const recheck = async (record: CommandRecord) => {
    const known = rechecked.get(record.command) ?? (await input.recheck(record));
    rechecked.set(record.command, known);
    return known;
  };
  const results: CheckedCriterion[] = [];
  for (const { id } of input.requirements.acceptanceCriteria) {
    const claim = input.claims.results.find(r => r.criterionId === id);
    const result = claim ? await checkOne(claim, input, recheck) : { status: 'unverified' as const, reason: '测试员没有给出结论', evidence: [] };
    results.push({ criterionId: id, notes: claim?.notes ?? '', ...result });
  }
  return results;
}

type Claim = Verification['results'][number];
type Outcome = Pick<CheckedCriterion, 'status' | 'reason' | 'evidence'>;

async function checkOne(claim: Claim, { commands, round }: CheckInput, recheck: (r: CommandRecord) => Promise<Recheck>): Promise<Outcome> {
  const ids = [...new Set(claim.evidence)];
  const cited = ids.map(id => commands.find(c => c.id === id));
  const known = cited.filter(c => c !== undefined).map(c => c.id);
  if (claim.status === 'failed') return { status: 'failed', reason: '测试员判定为失败', evidence: known };
  if (claim.status === 'unverified') return { status: 'unverified', reason: '测试员没有验证', evidence: known };

  const unverified = (reason: string, evidence = known): Outcome => ({ status: 'unverified', reason, evidence });
  if (ids.length === 0) return unverified('测试员声称通过，但没有引用执行记录');
  const usable: CommandRecord[] = [];
  const problems: string[] = [];
  for (const [index, record] of cited.entries()) {
    const id = ids[index]!;
    if (!record) return unverified(`测试员引用的 ${id} 不存在`);
    if (record.role !== 'tester' || record.round !== round || record.recheckOf) return unverified(`${id} 不是测试员在本轮执行的命令`);
    if (record.outcome !== 'executed') return unverified(`${id} 没有实际执行`);
    if (record.timedOut) return unverified(`${id} 执行超时`);
    if (record.exitCode !== 0) return { status: 'failed', reason: `测试员声称通过，但 ${id} 的退出码是 ${record.exitCode}`, evidence: [id] };
    const problem = evidenceProblem(record.command);
    if (problem) problems.push(`${id} ${problem}`);
    else usable.push(record);
  }
  if (usable.length === 0) return unverified(`引用的命令不能作为证据：${problems.join('；')}`);

  const evidence: string[] = [];
  for (const original of usable) {
    const { record, modifiedFiles } = await recheck(original);
    if (!record || record.outcome !== 'executed') return unverified(`${original.id} 没能由程序重新执行`);
    evidence.push(record.id);
    if (modifiedFiles.length > 0) return unverified(`${original.id} 会修改已有文件（${modifiedFiles.join('、')}），结果不可信`, evidence);
    if (record.exitCode !== 0) return unverified(`${original.id} 当时成功，但程序在最终提交上重新执行时退出码是 ${record.exitCode}`, evidence);
  }
  return { status: 'passed', reason: '程序在最终提交上重新执行，全部成功', evidence };
}
