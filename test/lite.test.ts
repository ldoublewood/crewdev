import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { beforeAll, describe, expect, it } from 'vitest';
import { git, goodRequirements, makeRepo, openEngine, promptOf, runCommand, runToEnd, submitTask, writeFile, type Script } from './helpers.js';

const claim = (status: string, evidence: string[] = []) => ({
  tool: 'submit_verification',
  input: { results: [{ criterionId: 'AC-1', status, evidence, notes: '说明' }] },
});
const check = runCommand('grep -q good a.txt');
const base: Script = {
  productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
  engineer: [writeFile('a.txt', 'good\n'), submitTask()],
  tester: [check, claim('passed', ['cmd-001'])],
};

async function setup(script: Script = {}) {
  const at = makeRepo();
  const opened = await openEngine(at, { ...base, ...script });
  opened.engine.init();
  return { at, ...opened };
}

describe('精简模式', () => {
  it('没有架构师和第二个确认点，工程师一次完成，验证后给出同样的结论和报告', async () => {
    const { at, engine, calls } = await setup();
    const first = await engine.start('需求'); // 不指定时就是精简模式
    expect(promptOf(first).kind).toBe('confirm-requirements');
    const outcome = await engine.respond(first.taskId, promptOf(first).promptId, { action: 'approve' });
    expect(outcome).toMatchObject({ status: 'completed', verdict: 'merge', commits: 1 });
    expect(calls.map(c => c.role)).toEqual(['productManager', 'engineer', 'engineer', 'tester', 'tester']);
    // 占位的设计文档不发给模型
    for (const c of calls.slice(1)) expect(c.seen).not.toContain('没有架构设计');
    expect(calls.find(c => c.role === 'tester')!.seen).toContain('用例名写上标准编号');
    expect(git(at.repo, 'log', '-1', '--format=%s', (outcome as { branch: string }).branch)).toBe('目标\n');
    const report = engine.report(first.taskId);
    expect(report).toContain('精简模式');
    expect(report).not.toContain('架构师 |');
  });

  it('证据规则不放宽：没有执行记录仍是未验证，失败仍会返工并可以提异议', async () => {
    const lying = await setup({ tester: [claim('passed')] });
    expect(await runToEnd(lying.engine, '需求', 'lite')).toMatchObject({ verdict: 'review', reason: 'unverified' });

    const fixed = await setup({
      engineer: [writeFile('a.txt', 'bad\n'), submitTask(), writeFile('a.txt', 'good\n'), submitTask()],
      tester: [check, claim('failed', ['cmd-001']), check, claim('passed', ['cmd-002'])],
    });
    expect(await runToEnd(fixed.engine, '需求', 'lite')).toMatchObject({ verdict: 'merge', commits: 2 });

    const dispute = { tool: 'submit_task', input: { summary: 's', disputes: [{ criterionId: 'AC-1', reason: 'r' }] } };
    const disputed = await setup({ engineer: [...base.engineer!, dispute], tester: [claim('failed'), claim('disputed')] });
    expect(await runToEnd(disputed.engine, '需求', 'lite')).toMatchObject({ verdict: 'review', reason: 'disputed' });
  });

  it('中断后换一个引擎恢复，仍然是精简模式', async () => {
    const { at, engine } = await setup();
    const first = await engine.start('需求', 'lite');
    const second = await openEngine(at, { engineer: base.engineer, tester: base.tester });
    const resumed = await second.engine.resume(first.taskId);
    expect(await second.engine.respond(first.taskId, promptOf(resumed).promptId, { action: 'approve' })).toMatchObject({ verdict: 'merge' });
    expect(second.calls.some(c => c.role === 'architect')).toBe(false);
    expect(second.engine.listTasks()[0]!.mode).toBe('lite');
  });

  it('旧版本创建的任务没有记录方式，按完整团队继续', async () => {
    const { engine } = await setup();
    const first = await engine.start('需求', 'full');
    const file = join(engine.listTasks()[0]!.dir, 'task.json');
    const { mode: _mode, ...old } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify(old));
    const next = await engine.respond(first.taskId, promptOf(first).promptId, { action: 'approve' });
    expect(promptOf(next).kind).toBe('confirm-design');
  });
});

describe('命令行', () => {
  const root = join(import.meta.dirname, '..');
  const dist = join(root, 'out', 'test-dist-lite');
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  }, 60_000);

  it('默认是精简模式，--full 用完整团队；写错的选项和空需求显示用法，不会创建任务', async () => {
    const at = makeRepo();
    const cli = async (...args: string[]) => {
      const env = { ...process.env, CREWDEV_HOME: at.homeDir };
      const child = spawn(process.execPath, [join(dist, 'cli/main.js'), ...args], { cwd: at.repo, env, stdio: ['ignore', 'pipe', 'ignore'] });
      const [output, [code]] = await Promise.all([text(child.stdout), once(child, 'exit')]);
      return { code: code as number, output };
    };
    await cli('init');
    const wrong = await Promise.all([['run', '--ful', '需求'], ['run', '--full'], ['run', '--lite'], ['run']].map(args => cli(...args)));
    expect(wrong.map(r => r.code)).toEqual([2, 2, 2, 2]);
    expect((await cli('status')).output).toContain('还没有任务');

    // 停在提问处，等待交互式终端
    expect(await Promise.all([cli('run', '默认方式'), cli('run', '--full', '完整方式')])).toMatchObject([{ code: 3 }, { code: 3 }]);
    const lines = (await cli('status')).output.split('\n');
    expect(lines[lines.findIndex(l => l.includes('默认方式')) + 1]).toContain('精简模式');
    expect(lines[lines.findIndex(l => l.includes('完整方式')) + 1]).toContain('完整团队');
  });
});
