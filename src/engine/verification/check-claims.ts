import type { Requirements, Verification } from '../documents/schemas.js';
import { sayIn, type Language } from '../language.js';
import { evidenceProblem } from '../execution/command-policy.js';
import type { CheckedCriterion, CheckedDefect, CommandRecord } from '../store/task-store.js';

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
  language: Language;
  recheck: (original: CommandRecord) => Promise<Recheck>;
}

/**
 * 核对测试员的结论。模型说“通过”不算数，必须同时满足：
 * 引用的命令确实由测试员在本轮执行过；退出码能说明问题；程序在最终提交上重新执行也成功。
 */
export async function checkClaims(input: CheckInput): Promise<{ criteria: CheckedCriterion[]; defects: CheckedDefect[] }> {
  const say = sayIn(input.language);
  const rechecked = new Map<string, Recheck>();
  const recheck = async (record: CommandRecord) => {
    const known = rechecked.get(record.command) ?? (await input.recheck(record));
    rechecked.set(record.command, known);
    return known;
  };
  const results: CheckedCriterion[] = [];
  for (const { id } of input.requirements.acceptanceCriteria) {
    const claim = input.claims.results.find(r => r.criterionId === id);
    const result = claim ? await checkOne(claim, input, recheck) : { status: 'unverified' as const, reason: say('测试员没有给出结论', 'the tester gave no result'), evidence: [] };
    results.push({ criterionId: id, notes: claim?.notes ?? '', ...result });
  }
  const defects: CheckedDefect[] = [];
  for (const [index, { evidence, ...defect }] of input.claims.defects.entries()) {
    defects.push({ id: `DEF-${index + 1}`, ...defect, ...(await checkDefect(evidence, input, recheck)) });
  }
  return { criteria: results, defects };
}

const MISSING_FILE = /Cannot find module|ERR_MODULE_NOT_FOUND|No such file|can't open file|not found/i;

/** 缺陷与“通过”相反：命令断言正确的行为，在最终提交上重新执行仍然失败，才算复现。 */
async function checkDefect(
  ids: string[],
  { commands, round, language }: CheckInput,
  recheck: (r: CommandRecord) => Promise<Recheck>,
): Promise<Pick<CheckedDefect, 'status' | 'reason' | 'evidence'>> {
  const say = sayIn(language);
  let reason = say('测试员没有给出能复现问题的命令', 'the tester gave no command that reproduces it');
  for (const id of new Set(ids)) {
    const original = commands.find(c => c.id === id);
    const usable =
      original?.role === 'tester' && original.round === round && !original.recheckOf && original.outcome === 'executed' && !original.timedOut && original.exitCode !== 0 && !evidenceProblem(original.command);
    if (!usable) continue;
    const { record, modifiedFiles } = await recheck(original);
    const outputOf = (r: CommandRecord) => `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    // 测试员的临时文件不会进入分支。因为找不到文件而失败，不能说明代码有问题。
    const missing = record && MISSING_FILE.test(outputOf(record)) && !MISSING_FILE.test(outputOf(original));
    if (record?.outcome === 'executed' && !record.timedOut && record.exitCode !== 0 && modifiedFiles.length === 0 && !missing) {
      return { status: 'confirmed', reason: say('程序在最终提交上重新执行，问题仍然存在', 'the program re-ran it on the final commit and the problem is still there'), evidence: [record.id] };
    }
    reason = say(`程序重新执行 ${id} 时没能复现`, `the program could not reproduce it by re-running ${id}`);
  }
  return { status: 'unconfirmed', reason, evidence: [] };
}

type Claim = Verification['results'][number];
type Outcome = Pick<CheckedCriterion, 'status' | 'reason' | 'evidence'>;

async function checkOne(claim: Claim, { commands, round, language }: CheckInput, recheck: (r: CommandRecord) => Promise<Recheck>): Promise<Outcome> {
  const say = sayIn(language);
  const ids = [...new Set(claim.evidence)];
  const cited = ids.map(id => commands.find(c => c.id === id));
  const known = cited.filter(c => c !== undefined).map(c => c.id);
  if (claim.status === 'failed') return { status: 'failed', reason: say('测试员判定为失败', 'the tester reported a failure'), evidence: known };
  if (claim.status === 'disputed') return { status: 'disputed', reason: say('测试员认为这条标准本身有误，需要你判断', 'the tester believes the criterion itself is wrong; your decision is needed'), evidence: known };
  if (claim.status === 'unverified') return { status: 'unverified', reason: say('测试员没有验证', 'the tester did not verify it'), evidence: known };

  const unverified = (reason: string, evidence = known): Outcome => ({ status: 'unverified', reason, evidence });
  if (ids.length === 0) return unverified(say('测试员声称通过，但没有引用执行记录', 'the tester claimed a pass without citing any executed command'));
  const usable: CommandRecord[] = [];
  const problems: string[] = [];
  for (const [index, record] of cited.entries()) {
    const id = ids[index]!;
    if (!record) return unverified(say(`测试员引用的 ${id} 不存在`, `${id}, cited by the tester, does not exist`));
    if (record.role !== 'tester' || record.round !== round || record.recheckOf) return unverified(say(`${id} 不是测试员在本轮执行的命令`, `${id} was not run by the tester in this round`));
    if (record.outcome !== 'executed') return unverified(say(`${id} 没有实际执行`, `${id} was not actually executed`));
    if (record.timedOut) return unverified(say(`${id} 执行超时`, `${id} timed out`));
    if (record.exitCode !== 0) return { status: 'failed', reason: say(`测试员声称通过，但 ${id} 的退出码是 ${record.exitCode}`, `the tester claimed a pass, but ${id} exited with ${record.exitCode}`), evidence: [id] };
    const problem = evidenceProblem(record.command, language);
    if (problem) problems.push(`${id} ${problem}`);
    else usable.push(record);
  }
  if (usable.length === 0) return unverified(say(`引用的命令不能作为证据：${problems.join('；')}`, `the cited commands are not evidence: ${problems.join('; ')}`));

  const evidence: string[] = [];
  for (const original of usable) {
    const { record, modifiedFiles } = await recheck(original);
    if (!record || record.outcome !== 'executed') return unverified(say(`${original.id} 没能由程序重新执行`, `the program could not re-run ${original.id}`));
    evidence.push(record.id);
    if (modifiedFiles.length > 0) return unverified(say(`${original.id} 会修改已有文件（${modifiedFiles.join('、')}），结果不可信`, `${original.id} modifies existing files (${modifiedFiles.join(', ')}), so its result cannot be trusted`), evidence);
    if (record.exitCode !== 0) return unverified(say(`${original.id} 当时成功，但程序在最终提交上重新执行时退出码是 ${record.exitCode}`, `${original.id} succeeded earlier, but exited with ${record.exitCode} when the program re-ran it on the final commit`), evidence);
  }
  return { status: 'passed', reason: say('程序在最终提交上重新执行，全部成功', 're-run by the program on the final commit, all succeeded'), evidence };
}

/** 找出“声称通过却引用了失败命令”的结论，返回给测试员的提醒。 */
export function findFailedEvidence(claims: Verification, commands: CommandRecord[]): string | undefined {
  const problems = claims.results
    .filter(r => r.status === 'passed')
    .flatMap(r =>
      r.evidence.flatMap(id => {
        const code = commands.find(c => c.id === id)?.exitCode;
        return code === undefined || code === 0 ? [] : [`${r.criterionId} 标为 passed，但引用的 ${id} 退出码是 ${code}`];
      }),
    );
  if (problems.length === 0) return undefined;
  return `${problems.join('；')}。请核实：代码有问题就标为 failed；检查写错了就改对后重新执行，并只引用成功的命令。`;
}
