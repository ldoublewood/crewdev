import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Engine, type BudgetAnswer, type BudgetStatus } from '../src/engine/index.js';
import { createDemoModel } from '../src/engine/models/demo-model.js';
import { git, goodRequirements, makeRepo, openEngine, promptOf, runCommand, runToEnd, submitTask, writeFile, type Script } from './helpers.js';

const design = {
  tool: 'submit_design',
  input: { approach: 'a', files: [], risks: [], tasks: [{ id: 'T-1', title: '实现', description: 'd', criteria: ['AC-1'] }] },
};
const passing = (evidence: string) => ({
  tool: 'submit_verification',
  input: { results: [{ criterionId: 'AC-1', status: 'passed', evidence: [evidence], notes: '' }] },
});
const base: Script = {
  productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
  architect: [design],
  engineer: [writeFile('a.txt', 'good\n'), submitTask()],
  tester: [runCommand('grep -q good a.txt'), passing('cmd-001')],
};

async function setup(config: object = {}, script: Script = {}) {
  const at = makeRepo();
  const opened = await openEngine(at, { ...base, ...script });
  const path = opened.engine.init();
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...config }));
  return { at, ...opened };
}

describe('预算（每次模型调用用 120 个 token，完整流程共 6 次调用）', () => {
  /** 达到上限时依次使用这些回答。 */
  function answerBudget(engine: Engine, answers: ((status: BudgetStatus) => BudgetAnswer)[]) {
    const asked: BudgetStatus[] = [];
    engine.subscribe(e => {
      if (e.type !== 'budget_exceeded') return;
      asked.push(e.status);
      const answer = answers.shift();
      queueMicrotask(() => (answer ? engine.answerBudget(e.requestId, answer(e.status)) : engine.interrupt()));
    });
    return asked;
  }

  it('80% 提醒一次；达到上限后，得到回答之前不再调用模型', async () => {
    const { engine, calls, events } = await setup({ budget: { maxTokens: 480 } });
    let callsWhenAsked = 0;
    const asked = answerBudget(engine, [
      status => {
        callsWhenAsked = calls.length;
        return { action: 'raise', limits: { ...status.limits, maxTokens: 10_000 } };
      },
    ]);
    expect(await runToEnd(engine)).toMatchObject({ verdict: 'merge' });
    // 480 的 80% 是 384：第 4 次调用后达到 480，直接触发上限，没有机会先提醒
    expect(asked).toMatchObject([{ tokens: 480 }]);
    expect(callsWhenAsked).toBe(4);
    expect(calls).toHaveLength(6);

    const second = await setup({ budget: { maxTokens: 700 } });
    expect(await runToEnd(second.engine)).toMatchObject({ verdict: 'merge' });
    expect(second.events.filter(e => e.type === 'budget_warning')).toMatchObject([{ status: { tokens: 600 } }]);
    expect(events.filter(e => e.type === 'budget_warning')).toHaveLength(0);
  });

  it('选择停止：不假装成功，报告写明没有完成', async () => {
    const { engine, calls } = await setup({ budget: { maxTokens: 300 } });
    answerBudget(engine, [() => ({ action: 'stop' })]);
    const outcome = await runToEnd(engine);
    expect(outcome).toMatchObject({ status: 'failed', error: expect.stringContaining('BUDGET_EXHAUSTED') });
    expect(calls).toHaveLength(3);
    expect(engine.report(outcome.taskId)).toContain('**不建议合并**：任务没有完成');
  });

  it('提问时离开，恢复后重新询问；提高后的上限会保存', async () => {
    const { at, engine } = await setup({ budget: { maxTokens: 300 } });
    answerBudget(engine, []);
    const stopped = await runToEnd(engine);
    expect(stopped.status).toBe('interrupted');
    const second = await openEngine(at, { engineer: base.engineer, tester: base.tester });
    const asked = answerBudget(second.engine, [status => ({ action: 'raise', limits: { ...status.limits, maxTokens: 5000 } })]);
    expect(await second.engine.resume(stopped.taskId)).toMatchObject({ verdict: 'merge' });
    expect(asked).toHaveLength(1);
  });

  it('费用上限同样有效；没有价格时不生效，并能查到是哪个模型', async () => {
    const roles = Object.fromEntries(['productManager', 'architect', 'engineer', 'tester'].map(r => [r, { model: 'x/m' }]));
    const priced = await setup({ roles, budget: { maxCost: 0.0005, maxTokens: null }, pricing: { models: { 'x/m': { input: 1, output: 5 } } } });
    const asked = answerBudget(priced.engine, [() => ({ action: 'stop' })]);
    await runToEnd(priced.engine);
    // 每次调用 0.0002，第三次之后超过 0.0005
    expect(asked[0]!.cost).toBeCloseTo(0.0006, 8);
    const unpriced = await setup({ roles, budget: { maxCost: 0.0005, maxTokens: null } });
    expect(unpriced.engine.unpricedModels()).toEqual(['x/m']);
    expect(await runToEnd(unpriced.engine)).toMatchObject({ verdict: 'merge' });
  });
});

describe('模型接口出错', () => {
  it('任务停下但不算失败，密钥不会出现在错误信息里，恢复后能完成', async () => {
    vi.stubEnv('SOME_API_KEY', 'sk-in-error-message');
    const at = makeRepo();
    const engine = await Engine.open({
      cwd: at.repo,
      homeDir: at.homeDir,
      resolveModel: role =>
        role === 'architect'
          ? new MastraLanguageModelV2Mock({
              doStream: async () => {
                throw Object.assign(new Error('Insufficient Balance for sk-in-error-message'), { statusCode: 402, isRetryable: false });
              },
            })
          : createDemoModel(role, 0),
    });
    engine.init();
    const outcome = await runToEnd(engine);
    vi.unstubAllEnvs();
    expect(outcome).toMatchObject({ status: 'interrupted', error: expect.stringContaining('Insufficient Balance') });
    expect(JSON.stringify(outcome)).not.toContain('sk-in-error');
    expect(engine.listTasks()[0]).toMatchObject({ status: 'interrupted', error: expect.stringContaining('Insufficient Balance') });

    const second = await openEngine(at);
    const resumed = await second.engine.resume(outcome.taskId);
    expect(promptOf(resumed).kind).toBe('confirm-design');
    expect(second.engine.listTasks()[0]!.error).toBeUndefined();
  });
});

describe('清理', () => {
  it('删除工作目录，保留分支、提交和报告', async () => {
    const { at, engine } = await setup();
    const outcome = await runToEnd(engine);
    const { branch } = outcome as { branch: string };
    const { dir } = engine.listTasks()[0]!;
    expect(await engine.inspectWorkFiles(outcome.taskId)).toMatchObject({ branch, unfinished: false, uncommitted: false });
    expect(await engine.clean(outcome.taskId)).toEqual({ backupRef: undefined });
    expect(existsSync(join(dir, 'worktree'))).toBe(false);
    expect(existsSync(join(dir, 'home'))).toBe(false);
    expect(git(at.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    expect(git(at.repo, 'show', `${branch}:a.txt`)).toBe('good\n');
    expect(engine.report(outcome.taskId)).toContain('验收报告');
    await engine.clean(outcome.taskId); // 重复清理不报错
  });

  it('清理任务不动共用缓存；单独清理缓存时，有任务在运行就拒绝', async () => {
    const { engine, approver } = await setup({}, { engineer: [runCommand('rm x')] });
    mkdirSync(engine.cacheDir, { recursive: true });
    writeFileSync(join(engine.cacheDir, 'keep'), '1');
    let refused: unknown;
    approver.answer = () => {
      try {
        engine.cleanCache();
      } catch (error) {
        refused = error;
      }
      queueMicrotask(() => engine.interrupt());
      return undefined;
    };
    const { taskId } = await runToEnd(engine);
    expect(refused).toMatchObject({ code: 'TASK_LOCKED' });
    await engine.clean(taskId);
    expect(existsSync(join(engine.cacheDir, 'keep'))).toBe(true);
    engine.cleanCache();
    expect(existsSync(engine.cacheDir)).toBe(false);
  });

  it('未完成的任务：改动先备份，清理后不能继续', async () => {
    const { at, engine, approver } = await setup({}, { engineer: [writeFile('half.txt', '半成品'), runCommand('rm x')] });
    approver.answer = () => void queueMicrotask(() => engine.interrupt());
    const { taskId } = await runToEnd(engine);
    expect(await engine.inspectWorkFiles(taskId)).toMatchObject({ unfinished: true, uncommitted: true });
    const { backupRef } = await engine.clean(taskId);
    expect(git(at.repo, 'show', `${backupRef}:half.txt`)).toBe('半成品');
    await expect(engine.resume(taskId)).rejects.toMatchObject({ code: 'TASK_NOT_RESUMABLE' });
  });
});

describe('进程被强制结束（真实的 kill -9）', () => {
  const root = join(import.meta.dirname, '..');
  const dist = join(root, 'out', 'test-dist-reliability');
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  }, 60_000);

  /** 在另一个进程里按脚本推进任务，等指定角色开始执行命令后强杀整个进程。 */
  async function killDuringCommand(at: { repo: string; homeDir: string }, script: Script) {
    const url = (file: string) => JSON.stringify(pathToFileURL(join(dist, file)).href);
    const code = `
      const { Engine } = await import(${url('engine/index.js')});
      const { toolCallStream } = await import(${url('engine/models/demo-model.js')});
      const { MastraLanguageModelV2Mock } = await import('@mastra/core/test-utils/llm-mock');
      const script = ${JSON.stringify(script)};
      const engine = await Engine.open({ cwd: ${JSON.stringify(at.repo)}, homeDir: ${JSON.stringify(at.homeDir)},
        resolveModel: role => new MastraLanguageModelV2Mock({ doStream: async () => toolCallStream(script[role].shift()) }) });
      engine.subscribe(e => { if (e.type === 'command_started' && e.command.includes('sleep')) setTimeout(() => console.log('RUNNING'), 300); });
      let o = await engine.start('需求', 'full');
      while (o.status === 'waiting') o = await engine.respond(o.taskId, o.prompt.promptId, { action: 'approve' });
      console.log('意外结束', JSON.stringify(o));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    const [output] = (await once(child.stdout, 'data')) as [Buffer];
    expect(String(output)).toContain('RUNNING');
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
  const isRunning = (pattern: string) => spawnSync('pgrep', ['-f', pattern]).status === 0;

  it.each(['off', 'auto'])('工程师执行命令时（隔离：%s）：残留的命令不会影响恢复，半成品存为备份，然后重做并完成', async isolation => {
    const { at, engine } = await setup({ commands: { isolation } });
    await killDuringCommand(at, { ...base, engineer: [writeFile('half.txt', '半成品'), runCommand('sleep 25.375; echo late > late.txt')] });
    // 没有隔离时命令会残留，由恢复流程清理；隔离环境会随主进程一起结束
    if (isolation === 'off') expect(isRunning('^sleep 25[.]375$')).toBe(true);
    const [task] = engine.listTasks();
    expect(task!.status).toBe('interrupted');

    const second = await openEngine(at, { engineer: base.engineer, tester: base.tester });
    const outcome = await second.engine.resume(task!.id);
    expect(outcome).toMatchObject({ verdict: 'merge', commits: 1 });
    expect(isRunning('^sleep 25[.]375$')).toBe(false);
    expect(second.calls.map(c => c.role)).toEqual(['engineer', 'engineer', 'tester', 'tester']);
    expect(git(at.repo, 'ls-tree', '--name-only', (outcome as { branch: string }).branch)).toBe('a.txt\nhello.txt\n');
    expect(second.events.find(e => e.type === 'changes_set_aside')).toMatchObject({ reason: 'interrupted' });
  });

  it('测试员执行命令时：工程师的工作不重做，验证重新进行', async () => {
    const { at, engine } = await setup();
    await killDuringCommand(at, { ...base, tester: [runCommand('sleep 25.625')] });
    const second = await openEngine(at, { tester: base.tester });
    expect(await second.engine.resume(engine.listTasks()[0]!.id)).toMatchObject({ verdict: 'merge', commits: 1 });
    expect(second.calls.map(c => c.role)).toEqual(['tester', 'tester']);
  });
});

it('配置为英文时，报告和确认原因不含程序写的中文', async () => {
  const { engine, events, approver } = await setup({ language: 'en' }, {
    productManager: [{ tool: 'submit_requirements', input: { goal: 'g', scope: ['s'], outOfScope: [], acceptanceCriteria: [{ id: 'AC-1', description: 'd' }] } }],
    architect: [{ tool: 'submit_design', input: { ...design.input, tasks: [{ id: 'T-1', title: 'do', description: 'd', criteria: ['AC-1'] }] } }],
    engineer: [writeFile('a.txt', 'good\n'), runCommand('rm b.txt'), submitTask('done')],
    tester: [runCommand('cat a.txt'), passing('cmd-002')],
  });
  approver.answer = () => ({ decision: 'deny' });
  let outcome = await engine.start('request', 'full');
  while (outcome.status === 'waiting') outcome = await engine.respond(outcome.taskId, outcome.prompt.promptId, { action: 'approve' });
  expect(engine.report(outcome.taskId)).not.toMatch(/[\u4e00-\u9fff]/);
  expect(JSON.stringify(events.filter(e => e.type === 'approval_requested'))).not.toMatch(/[\u4e00-\u9fff]/);
});
