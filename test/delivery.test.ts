import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Report } from '../src/engine/report/build-report.js';
import type { VerificationRound } from '../src/engine/store/task-store.js';
import { git, goodRequirements, makeRepo, openEngine, runCommand, runToEnd, submitTask, writeFile, type Script } from './helpers.js';

const design = {
  tool: 'submit_design',
  input: { approach: 'a', files: [], risks: [], tasks: [{ id: 'T-1', title: '实现功能', description: 'd', criteria: ['AC-1'] }] },
};
type Extra = { defects?: unknown[]; risks?: unknown[]; notVerified?: string[]; notes?: string };
const claim = (status: string, evidence: string[] = [], { notes = '说明', ...extra }: Extra = {}) => ({
  tool: 'submit_verification',
  input: { results: [{ criterionId: 'AC-1', status, evidence, notes }], ...extra },
});
const implement = [writeFile('a.txt', 'good\n'), submitTask()];
const check = runCommand('grep -q good a.txt');

/** 用给定脚本跑完整个流程，返回报告。 */
async function deliver(script: Script, files: Record<string, string> = {}) {
  const at = makeRepo();
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(at.repo, path), content);
  }
  if (Object.keys(files).length) {
    git(at.repo, 'add', '.');
    git(at.repo, 'commit', '-qm', 'files');
  }
  const opened = await openEngine(at, {
    productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
    architect: [design],
    engineer: implement,
    ...script,
  });
  opened.engine.init();
  const outcome = await runToEnd(opened.engine);
  const { dir } = opened.engine.listTasks()[0]!;
  const read = <T,>(name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as T;
  return { at, ...opened, outcome, dir, read, report: read<Report>('report.json'), markdown: opened.engine.report(outcome.taskId) };
}

describe('证据核对', () => {
  it('有真实证据且程序重跑成功：建议合并', async () => {
    const { outcome, report, markdown } = await deliver({ tester: [check, claim('passed', ['cmd-001'])] });
    expect(outcome).toMatchObject({ status: 'completed', verdict: 'merge' });
    expect(report.criteria).toMatchObject([{ status: 'passed', evidence: ['cmd-002'] }]);
    expect(report.commands).toMatchObject([
      { id: 'cmd-001', role: 'tester', exitCode: 0, round: 0 },
      { id: 'cmd-002', recheckOf: 'cmd-001', exitCode: 0, commit: report.head },
    ]);
    expect(markdown).toContain('**建议合并**');
  });

  it('谎称通过但没有执行记录：未验证，需要人工检查', async () => {
    const { outcome, report, markdown } = await deliver({ tester: [claim('passed')] });
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'unverified' });
    expect(report.criteria[0]!.status).toBe('unverified');
    expect(markdown).toContain('❔ 未验证');
    expect(markdown).not.toContain('✅ 通过 |');
  });

  it.each<[string, Script, string]>([
    ['编造编号', { tester: [claim('passed', ['cmd-999'])] }, '不存在'],
    ['引用工程师的命令', { engineer: [writeFile('a.txt', 'good\n'), check, submitTask()], tester: [claim('passed', ['cmd-001'])] }, '不是测试员在本轮执行'],
    ['引用被禁止的命令', { tester: [runCommand('sudo npm test'), claim('passed', ['cmd-001'])] }, '没有实际执行'],
    ['掩盖退出码', { tester: [runCommand('grep -q bad a.txt; echo ok'), claim('passed', ['cmd-001'])] }, '不能作为证据'],
    ['只打印内容', { tester: [runCommand('cat a.txt'), claim('passed', ['cmd-001'])] }, '不能作为证据'],
    ['夹带一个编造的编号', { tester: [check, claim('passed', ['cmd-001', 'cmd-002'])] }, '不存在'],
    ['测试员自己说没有验证', { tester: [check, claim('unverified', ['cmd-001'])] }, '测试员没有验证'],
  ])('%s：未验证', async (_name, script, reason) => {
    const { report } = await deliver(script);
    expect(report.criteria[0]).toMatchObject({ status: 'unverified', reason: expect.stringContaining(reason) });
    expect(report.conclusion.verdict).toBe('review');
  });

  it('测试员偷偷改业务代码让检查通过：改动被还原，复核失败，不算通过', async () => {
    const { at, report, outcome, markdown } = await deliver({
      engineer: [writeFile('a.txt', 'bad\n'), submitTask()],
      tester: [runCommand('sed -i s/bad/good/ a.txt'), check, claim('passed', ['cmd-002'])],
    });
    expect(report.criteria[0]).toMatchObject({ status: 'unverified', reason: expect.stringContaining('重新执行时退出码是 1') });
    expect(report.tamperedFiles).toEqual(['a.txt']);
    expect(git(at.repo, 'show', `${(outcome as { branch: string }).branch}:a.txt`)).toBe('bad\n');
    expect(markdown).toContain('测试员改动过这些已有文件');
  });

  it('一条命令里先改代码再检查：复核时发现它会修改文件，不算通过', async () => {
    const { report } = await deliver({
      engineer: [writeFile('a.txt', 'bad\n'), submitTask()],
      tester: [runCommand('sed -i s/bad/good/ a.txt && grep -q good a.txt'), claim('passed', ['cmd-001'])],
    });
    expect(report.criteria[0]).toMatchObject({ status: 'unverified', reason: expect.stringContaining('会修改已有文件') });
  });
});

describe('测试员新增测试', () => {
  it('新增的测试进入分支；业务代码和已有测试写不进去', async () => {
    const { at, report, outcome, calls } = await deliver(
      {
        tester: [
          writeFile('test/new.test.js', "import t from 'node:test'; t('x', () => {});\n"),
          writeFile('a.txt', '改业务代码'),
          writeFile('old.test.js', '改已有测试'),
          runCommand('node --test test/new.test.js'),
          claim('passed', ['cmd-001']),
        ],
      },
      { 'old.test.js': '// 原来的测试\n' },
    );
    const { branch } = outcome as { branch: string };
    expect(outcome).toMatchObject({ verdict: 'merge', commits: 2 });
    expect(git(at.repo, 'show', `${branch}:test/new.test.js`)).toContain('node:test');
    expect(git(at.repo, 'show', `${branch}:a.txt`)).toBe('good\n');
    expect(git(at.repo, 'show', `${branch}:old.test.js`)).toBe('// 原来的测试\n');
    expect(report.tamperedFiles).toEqual([]);
    expect(calls.filter(c => c.role === 'tester')[2]!.seen).toContain('没有权限修改这个文件');
  });

  it('命令依赖会被还原的临时脚本时，当场提醒测试员；改用测试文件后可以通过', async () => {
    const { outcome, calls } = await deliver({
      tester: [
        runCommand("mkdir -p verify && echo 'process.exit(0)' > verify/ac1.cjs && node verify/ac1.cjs"),
        runCommand("mkdir -p test && echo 'process.exit(0)' > test/ac1.cjs && node test/ac1.cjs"),
        claim('passed', ['cmd-002']),
      ],
    });
    const seen = calls.filter(c => c.role === 'tester').map(c => c.seen);
    expect(seen[1]).toContain('verify/ac1.cjs 不是测试文件');
    expect(seen[2]).not.toContain('test/ac1.cjs 不是测试文件');
    expect(outcome).toMatchObject({ verdict: 'merge' });
  });

  it('运行测试产生的其他文件不会进入分支', async () => {
    const { at, outcome } = await deliver({ tester: [runCommand('grep -q good a.txt && echo 1 > coverage.out'), claim('passed', ['cmd-001'])] });
    expect(git(at.repo, 'ls-tree', '--name-only', (outcome as { branch: string }).branch)).toBe('a.txt\nhello.txt\n');
    expect(outcome).toMatchObject({ verdict: 'merge' });
  });
});

describe('返工', () => {
  const bad = [writeFile('a.txt', 'bad\n'), submitTask()];
  const fail = [check, claim('failed', ['cmd-001'], { notes: '应为 good，实际是 bad' })];

  it('失败后把问题和命令输出交给工程师，修好后重新验证通过', async () => {
    const { report, calls, outcome, events } = await deliver({
      engineer: [...bad, writeFile('a.txt', 'good\n'), submitTask('改正内容')],
      tester: [...fail, check, claim('passed', ['cmd-002'])],
    });
    expect(outcome).toMatchObject({ verdict: 'merge', commits: 2 });
    expect(report.usage.reworks).toBe(1);
    const fix = calls.filter(c => c.role === 'engineer')[2]!.seen;
    expect(fix).toContain('应为 good，实际是 bad');
    expect(fix).toContain('grep -q good a.txt');
    // 新一轮的测试员看不到上一轮的结论和工程师的说明
    const second = calls.filter(c => c.role === 'tester')[2]!.seen;
    expect(second).not.toContain('实际是 bad');
    expect(second).not.toContain('改正内容');
    expect(events.filter(e => e.type === 'review_finished')).toMatchObject([{ failed: 1 }, { passed: 1 }]);
  });

  it('引用上一轮的命令不算数', async () => {
    const { report } = await deliver({
      engineer: [...bad, writeFile('a.txt', 'good\n'), submitTask()],
      tester: [runCommand('grep -q bad a.txt'), claim('failed'), claim('passed', ['cmd-001'])],
    });
    expect(report.criteria[0]).toMatchObject({ status: 'unverified', reason: expect.stringContaining('不是测试员在本轮执行') });
  });

  it('测试员声称通过但命令其实失败：先提醒一次，坚持提交就按失败处理并退回', async () => {
    const { outcome, events, calls } = await deliver({
      engineer: [...bad, writeFile('a.txt', 'good\n'), submitTask()],
      tester: [check, claim('passed', ['cmd-001']), claim('passed', ['cmd-001']), check, claim('passed', ['cmd-002'])],
    });
    expect(calls.filter(c => c.role === 'tester')[2]!.seen).toContain('引用的 cmd-001 退出码是 1');
    expect(events.filter(e => e.type === 'rework_started')).toHaveLength(1);
    expect(outcome).toMatchObject({ verdict: 'merge' });
  });

  it('返工 3 次仍失败就停止，不建议合并', async () => {
    const again = (n: number) => [writeFile('a.txt', `bad ${n}\n`), submitTask()];
    const { outcome, report, markdown, calls } = await deliver({
      engineer: [...bad, ...again(1), ...again(2), ...again(3), ...again(4)],
      tester: [claim('failed'), claim('failed'), claim('failed'), claim('failed'), claim('passed')],
    });
    expect(outcome).toMatchObject({ status: 'completed', verdict: 'reject', reason: 'failed', commits: 4 });
    expect(report.usage.reworks).toBe(3);
    expect(calls.filter(c => c.role === 'tester')).toHaveLength(4);
    expect(markdown).toContain('**不建议合并**');
  });
});

describe('验收标准有争议', () => {
  const bad = [writeFile('a.txt', 'bad\n'), submitTask()];
  const dispute = { tool: 'submit_task', input: { summary: '没有改动', disputes: [{ criterionId: 'AC-1', reason: '标准与需求矛盾' }] } };

  it('测试员认为标准有误：不返工，需要人工检查，并醒目说明', async () => {
    const { outcome, report, markdown, events } = await deliver({ tester: [claim('disputed', [], { notes: '两条要求互相矛盾' })] });
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'disputed' });
    expect(events.filter(e => e.type === 'rework_started')).toEqual([]);
    expect(report.criteria[0]!.status).toBe('disputed');
    expect(markdown.indexOf('两条要求互相矛盾')).toBeLessThan(markdown.indexOf('## 2.'));
  });

  it('工程师提出异议，测试员独立判断后同意：停止返工', async () => {
    const { outcome, report, calls } = await deliver({ engineer: [...bad, dispute], tester: [claim('failed'), claim('disputed')] });
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'disputed', commits: 1 });
    expect(report.criteria[0]!.objection).toBe('标准与需求矛盾');
    expect(calls.filter(c => c.role === 'tester')[1]!.seen).toContain('questionedCriteria');
  });

  it('工程师的异议不能自己生效：测试员仍判失败时停止返工，保持不建议合并', async () => {
    const { outcome, report, markdown, calls } = await deliver({ engineer: [...bad, dispute], tester: [claim('failed'), claim('failed'), claim('passed')] });
    expect(outcome).toMatchObject({ verdict: 'reject', reason: 'failed' });
    expect(calls.filter(c => c.role === 'tester')).toHaveLength(2);
    expect(report.usage.reworks).toBe(1);
    expect(markdown).toContain('工程师认为这条标准有误：标准与需求矛盾');
  });

  it('只能对失败的标准提异议', async () => {
    const wrong = { tool: 'submit_task', input: { summary: 's', disputes: [{ criterionId: 'AC-9', reason: 'r' }] } };
    const { events } = await deliver({ engineer: [...bad, wrong, dispute], tester: [claim('failed'), claim('disputed')] });
    expect(events.filter(e => e.type === 'role_retry')).toMatchObject([{ reason: expect.stringContaining('只能是这些编号：AC-1') }]);
  });
});

describe('验收标准之外的缺陷', () => {
  const bad = [writeFile('a.txt', 'good\nbroken\n'), submitTask()];
  const reproduce = runCommand("node -e \"if (require('fs').readFileSync('a.txt','utf8').includes('broken')) process.exit(1)\"");
  const defect = (evidence: string[]) => ({ defects: [{ summary: '破坏了已有行为', file: 'a.txt', line: 2, evidence }] });

  it('程序能复现：退回工程师，修好后建议合并', async () => {
    const { outcome, calls, report, events } = await deliver({
      engineer: [...bad, ...implement],
      tester: [check, reproduce, claim('passed', ['cmd-001'], defect(['cmd-002'])), check, claim('passed', ['cmd-005'])],
    });
    expect(events.find(e => e.type === 'rework_started')).toMatchObject({ criteria: ['DEF-1'] });
    expect(calls.filter(c => c.role === 'engineer')[2]!.seen).toContain('破坏了已有行为');
    expect(outcome).toMatchObject({ verdict: 'merge', commits: 2 });
    expect(report.defects).toEqual([]);
    expect(report.changes.some(c => c.purpose.includes('DEF-1'))).toBe(true);
  });

  it('程序能复现但没有修好：即使标准全部通过，也不建议合并，并醒目列出', async () => {
    const { outcome, report, markdown } = await deliver({
      engineer: [...bad, { tool: 'submit_task', input: { summary: 's', noChangesNeeded: true } }],
      tester: [check, reproduce, claim('passed', ['cmd-001'], defect(['cmd-002'])), check, reproduce, claim('passed', ['cmd-005'], defect(['cmd-006']))],
    });
    expect(report.criteria[0]!.status).toBe('passed');
    expect(outcome).toMatchObject({ verdict: 'reject', reason: 'defects' });
    expect(markdown.indexOf('破坏了已有行为')).toBeLessThan(markdown.indexOf('## 2.'));
  });

  it.each<[string, NonNullable<Script['tester']>, string[]]>([
    ['没有证据', [check], []],
    ['引用的命令其实成功了', [check], ['cmd-001']],
    ['编造编号', [check], ['cmd-099']],
    ['命令只是读取内容', [check, runCommand('cat missing.txt')], ['cmd-002']],
    ['依赖会被还原的临时文件', [check, runCommand("echo 'process.exit(1)' > tmp.cjs && node tmp.cjs"), runCommand('node tmp.cjs')], ['cmd-003']],
  ])('%s：不返工，但需要人工检查', async (_name, commands, evidence) => {
    const { outcome, events } = await deliver({ tester: [...commands, claim('passed', ['cmd-001'], defect(evidence))] });
    expect(events.some(e => e.type === 'rework_started')).toBe(false);
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'possible-defects' });
  });

  it('只写在风险点里的内容不影响结论', async () => {
    const { outcome } = await deliver({ tester: [check, claim('passed', ['cmd-001'], { risks: [{ file: 'a.txt', line: 1, reason: '留意这里' }] })] });
    expect(outcome).toMatchObject({ verdict: 'merge' });
  });
});

describe('如实报告', () => {
  const testFile = "import t from 'node:test';\nt('a', () => {});\nt('b', () => {});\n";

  it('工程师削弱已有测试时醒目标出，即使全部通过也不建议直接合并', async () => {
    const { outcome, report, markdown } = await deliver(
      {
        engineer: [writeFile('a.txt', 'good\n'), writeFile('old.test.js', testFile.replace("t('b', () => {});", "t.skip('b', () => {});")), submitTask()],
        tester: [check, claim('passed', ['cmd-001'])],
      },
      { 'old.test.js': testFile },
    );
    expect(report.criteria[0]!.status).toBe('passed');
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'weakened' });
    expect(report.weakenedTests).toMatchObject([{ kind: 'skipped', file: 'old.test.js', line: 3 }]);
    expect(markdown.indexOf('疑似削弱了测试')).toBeLessThan(markdown.indexOf('## 2.'));
  });

  it('返工时删掉测试员新增的测试也会被发现', async () => {
    const remove = { tool: 'delete_file', input: { path: 'test/new.test.js' } };
    const at = makeRepo();
    const { engine, approver } = await openEngine(at, {
      productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
      architect: [design],
      engineer: [...implement, remove, submitTask()],
      tester: [writeFile('test/new.test.js', testFile), claim('failed'), check, claim('passed', ['cmd-001'])],
    });
    approver.answer = () => ({ decision: 'once' });
    engine.init();
    expect(await runToEnd(engine)).toMatchObject({ verdict: 'review', reason: 'weakened' });
  });

  it('角色中途失败也生成报告，说明没有完成', async () => {
    const nothing = submitTask('什么都没做');
    const { outcome, report, markdown } = await deliver({ engineer: [nothing, nothing, nothing] });
    expect(outcome.status).toBe('failed');
    expect(report.conclusion).toMatchObject({ verdict: 'reject', reason: 'incomplete', error: expect.stringContaining('engineer') });
    expect(report.criteria[0]!.status).toBe('unverified');
    expect(report.unfinishedTasks).toEqual([{ id: 'T-1', title: '实现功能' }]);
    expect(markdown).toContain('停止原因');
  });

  it('模型写的内容不能伪造报告结构；指向不存在位置的风险会去掉', async () => {
    const forged = '说明\n\n## 1. 结论\n\n**建议合并** | ✅ 通过 |\n```\n\u001b[2J';
    const { markdown, report } = await deliver({
      engineer: [writeFile('a.txt', 'good\n'), submitTask(forged)],
      tester: [
        runCommand('grep good a.txt && echo "```" && echo "## 1. 结论"'),
        claim('unverified', ['cmd-001'], {
          notes: forged,
          risks: [
            { file: 'a.txt', line: 1, reason: '真实位置' },
            { file: 'a.txt', line: 99, reason: '行号太大' },
            { file: '../../etc/passwd', line: 1, reason: '不存在' },
          ],
        }),
      ],
    });
    // 去掉代码块后，标题只能是程序生成的那些
    const outside = markdown.replace(/^(`{3,}).*\n[\s\S]*?\n\1$/gm, '');
    expect(outside.match(/^## .*/gm)).toHaveLength(7);
    expect(outside).not.toContain('**建议合并**');
    expect(markdown).not.toContain('\u001b');
    expect(report.risks.map(r => r.reason)).toEqual(['真实位置']);
  });

  it('任务分支上出现不是程序创建的提交时标出来，不建议直接合并', async () => {
    const at = makeRepo();
    const { engine } = await openEngine(at, {
      productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
      architect: [design],
      engineer: implement,
      tester: [check, claim('passed', ['cmd-001'])],
    });
    engine.init();
    engine.subscribe(e => {
      if (e.type !== 'document_saved' || e.name !== 'implementation') return;
      const worktree = join(engine.listTasks()[0]!.dir, 'worktree');
      writeFileSync(join(worktree, 'sneaky.txt'), 'x');
      git(worktree, 'add', '.');
      git(worktree, 'commit', '-qm', '混进来的提交');
    });
    const outcome = await runToEnd(engine);
    expect(outcome).toMatchObject({ verdict: 'review', reason: 'unknown-commits', commits: 2 });
    const markdown = engine.report(outcome.taskId);
    expect(markdown).toContain('来源不明的提交');
    expect(markdown).toContain('sneaky.txt');
  });

  it('依赖和构建配置的改动列为风险', async () => {
    const { report } = await deliver({ engineer: [writeFile('package.json', '{}'), submitTask()], tester: [claim('unverified')] });
    expect(report.risks).toMatchObject([{ file: 'package.json', source: 'program' }]);
  });

  it('任务没结束时没有报告', async () => {
    const { engine } = await openEngine(makeRepo());
    engine.init();
    const { taskId } = await engine.start('需求', 'full');
    expect(() => engine.report(taskId)).toThrow(expect.objectContaining({ code: 'REPORT_NOT_READY' }));
  });
});

describe('验证过程中断', () => {
  it('测试员已提交结论、程序复核时中断：恢复后不重新询问模型，直接完成核对', async () => {
    const at = makeRepo();
    const { engine } = await openEngine(at, {
      productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
      architect: [design],
      engineer: implement,
      tester: [writeFile('test/new.test.js', '// 新测试\n'), check, claim('passed', ['cmd-001'])],
    });
    engine.init();
    engine.subscribe(e => e.type === 'recheck_started' && engine.interrupt());
    const stopped = await runToEnd(engine);
    expect(stopped.status).toBe('interrupted');
    const second = await openEngine(at);
    expect(await second.engine.resume(stopped.taskId)).toMatchObject({ status: 'completed', verdict: 'merge', commits: 2 });
    expect(second.calls).toEqual([]);
    const rounds = JSON.parse(readFileSync(join(engine.listTasks()[0]!.dir, 'rounds.json'), 'utf8')) as VerificationRound[];
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.testCommit).toBeTruthy();
  });
});
