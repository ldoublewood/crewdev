import { mkdirSync } from 'node:fs';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { LibSQLStore } from '@mastra/libsql';
import { describe, expect, it } from 'vitest';
import { writeDefaultConfig, readConfig, type Role } from '../src/engine/config/config.js';
import type { EngineEvent } from '../src/engine/events.js';
import { LocalBackend } from '../src/engine/local-backend.js';
import { createDemoModel, toolCallStream } from '../src/engine/models/demo-model.js';
import { RepoStore } from '../src/engine/store/file-task-store.js';
import { TaskRunner, type TaskOutcome } from '../src/engine/task-runner.js';
import { git, goodRequirements, makeRepo, runCommand, submitTask, writeFile, type Script } from './helpers.js';

const requirements = [{ tool: 'submit_requirements', input: goodRequirements }];
const claim = (status: string, evidence: string[] = []) => ({ tool: 'submit_verification', input: { results: [{ criterionId: 'AC-1', status, evidence, notes: '' }] } });

/** 每次推进都换一个全新的执行核心，模拟另一个工作进程接手。 */
function setup(script: Script) {
  const at = makeRepo();
  mkdirSync(at.homeDir);
  writeDefaultConfig(at.repo);
  const tasks = new RepoStore(at.homeDir, at.repo);
  const store = tasks.create('需求', 'lite');
  const queues = structuredClone({ productManager: requirements, ...script });
  const calls: { role: Role; seen: string }[] = [];
  const events: EngineEvent[] = [];
  const config = readConfig(at.repo);
  const advance = (answer?: Parameters<TaskRunner['advance']>[2]) =>
    new TaskRunner({
      backend: new LocalBackend(at.repo, tasks.cacheDir),
      waitInPlace: false,
      redact: text => text,
      createStorage: () => {
        const storage = new LibSQLStore({ id: 'x', url: store.databaseUrl });
        return { store: storage, close: () => storage.close() };
      },
      onEvent: e => events.push(e),
      resolveModel: role =>
        new MastraLanguageModelV2Mock({
          doStream: async options => {
            calls.push({ role, seen: JSON.stringify(options.prompt) });
            const next = queues[role]?.shift();
            return next ? toolCallStream(next) : createDemoModel(role, 0).doStream(options);
          },
        }),
    }).advance(tasks.open(store.id), config, answer);
  const start = async () => {
    const first = await advance();
    if (first.status !== 'waiting') throw new Error(JSON.stringify(first));
    return advance({ promptId: first.prompt.promptId, response: { action: 'approve' } });
  };
  return { at, store, calls, events, advance, start, config };
}

const pausedOn = (outcome: TaskOutcome) => {
  if (outcome.status !== 'paused') throw new Error(JSON.stringify(outcome));
  return outcome.request;
};

describe('等待用户时放手，答复后由另一个进程接着做', () => {
  it('同意命令：由程序执行，模型不用再请求一次', async () => {
    const t = setup({ engineer: [writeFile('a.txt', '1'), writeFile('b.txt', '1'), runCommand('rm b.txt'), submitTask()] });
    const request = pausedOn(await t.start());
    expect(request).toMatchObject({ approval: { command: 'rm b.txt', role: 'engineer' } });
    const before = t.calls.length;

    // 没有答复时重复推进，不会调用模型，也不会重复提问
    expect(pausedOn(await t.advance()).requestId).toBe(request.requestId);
    expect(t.calls).toHaveLength(before);
    expect(t.events.filter(e => e.type === 'approval_requested')).toHaveLength(1);

    t.store.decide({ decision: 'once' });
    const outcome = await t.advance();
    expect(outcome).toMatchObject({ status: 'completed', commits: 1 });
    expect(git(t.at.repo, 'ls-tree', '--name-only', (outcome as { branch: string }).branch)).toBe('a.txt\nhello.txt\n');
    expect(t.calls[before]!.seen).toContain('退出码：0');
    expect(t.store.readCommands().filter(c => c.command === 'rm b.txt')).toHaveLength(1);
    expect(t.store.readDecisions()).toEqual([]);
  });

  it('拒绝并说明：命令没有执行，模型能看到用户的话', async () => {
    const t = setup({ engineer: [writeFile('a.txt', '1'), { tool: 'delete_file', input: { path: 'a.txt' } }, submitTask()] });
    pausedOn(await t.start());
    const before = t.calls.length;
    t.store.decide({ decision: 'deny', feedback: '请保留它' });
    expect(await t.advance()).toMatchObject({ status: 'completed', commits: 1 });
    expect(t.calls[before]!.seen).toContain('请保留它');
  });

  it('同意删除文件：由程序删除', async () => {
    const t = setup({ engineer: [{ tool: 'delete_file', input: { path: 'hello.txt' } }, submitTask()] });
    pausedOn(await t.start());
    t.store.decide({ decision: 'once' });
    const outcome = await t.advance();
    expect(git(t.at.repo, 'ls-tree', '--name-only', (outcome as { branch: string }).branch)).toBe('');
  });

  it('复核中多条命令各需确认一次：不会来回重复提问', async () => {
    const t = setup({
      engineer: [writeFile('a.txt', '1'), submitTask()],
      tester: [runCommand('rm -f x1 && grep -q 1 a.txt'), runCommand('rm -f x2 && grep -q 1 a.txt'), claim('passed', ['cmd-001', 'cmd-002'])],
    });
    let outcome = await t.start();
    let asked = 0;
    for (; outcome.status === 'paused'; asked++) {
      expect(asked).toBeLessThan(5);
      t.store.decide({ decision: 'once' });
      outcome = await t.advance();
    }
    expect(outcome).toMatchObject({ status: 'completed' });
    // 测试员两条，程序复核两条
    expect(asked).toBe(4);
  });

  it('达到费用上限：暂停，提高上限后继续；选择停止则失败', async () => {
    for (const [answer, status] of [
      [{ action: 'raise', limits: { maxTokens: null, maxCost: null } }, 'completed'],
      [{ action: 'stop' }, 'failed'],
    ] as const) {
      const t = setup({ engineer: [writeFile('a.txt', '1'), submitTask()] });
      t.config.budget = { maxTokens: 200, maxCost: null };
      expect(pausedOn(await t.start())).toMatchObject({ key: 'budget' });
      const before = t.calls.length;
      t.store.decide(answer);
      expect((await t.advance()).status).toBe(status);
      if (status === 'failed') expect(t.calls).toHaveLength(before);
    }
  });
});
