import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { runCommand, submitTask, writeFile } from '../test/helpers.js';
import { docker } from '../test-sandbox/providers.js';
import { claim, startStack, type Stack } from './worker-kit.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(() => stack?.close());
afterEach(async () => {
  await stack.db.asSystem(query => query('delete from tasks'));
  await stack.worker().worker.sweep();
});

it('等待太久：保存改动并销毁沙箱；答复后重建环境，接着原来的对话完成', async () => {
  const t = await stack.newTask();
  const { run, worker, calls } = stack.worker({
    engineer: [writeFile('a.txt', 'good\n'), writeFile('b.txt', 'x'), runCommand('rm b.txt'), submitTask()],
    tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])],
  }, { parkAfterMs: 60_000 });
  await run();
  await t.answer({ action: 'approve' });
  await run();
  expect(await worker.parkIdle()).toBe(0); // 还没到时间
  await stack.db.asSystem(query => query(`update tasks set updated_at = now() - interval '2 minutes'`));
  expect(await worker.parkIdle()).toBe(1);
  expect(await t.sandboxes()).toEqual([]);
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ payload: { command: 'rm b.txt' } }] });
  expect(await worker.parkIdle()).toBe(0);

  const before = calls.length;
  await t.answer({ decision: 'once' });
  await run();
  expect(await t.get()).toMatchObject({ status: 'completed' });
  expect(calls[before]!.seen).toContain('执行环境重建过');
  expect(calls[before]!.seen).toContain('退出码：0');
  const patch = await t.text('patch');
  expect(patch).toContain('a.txt');
  expect(patch).not.toContain('b.txt');
  expect(await t.sandboxes()).toEqual([]);
});

it('沙箱服务暂时不可用：停下来等用户继续，不判定任务失败', async () => {
  const t = await stack.newTask();
  const provider = Object.create(docker, { create: { value: async () => { throw new Error('服务繁忙'); } } });
  await stack.worker({}, { provider }).run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'retry', payload: { error: expect.stringContaining('服务繁忙') } }] });
  await t.answer({ action: 'continue' });
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'gate' }] });
});

it('GitHub 暂时连不上：同样可以继续', async () => {
  const t = await stack.newTask();
  const [repository] = stack.fake.repositories;
  const { path } = repository!;
  repository!.path = '/nonexistent';
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ prompts: [{ kind: 'retry' }] });
  repository!.path = path;
  await t.answer({ action: 'continue' });
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ prompts: [{ kind: 'gate' }] });
});
