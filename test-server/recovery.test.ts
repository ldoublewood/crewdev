import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { git, runCommand, submitTask, writeFile, type Script } from '../test/helpers.js';
import { dockerOptions } from '../test-sandbox/providers.js';
import { masterKey } from './helpers.js';
import { claim, startStack, type Stack } from './worker-kit.js';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'out', `test-dist-server-${process.pid}`);
const LEASE_MS = 3000;
let stack: Stack;
let child: ChildProcess | undefined;
let output = '';

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  stack = await startStack();
});
afterEach(async () => {
  child?.kill('SIGKILL');
  await stack.db.asSystem(query => query('delete from tasks'));
});
afterAll(async () => {
  rmSync(dist, { recursive: true, force: true });
  await stack?.close();
});

/** 启动一个真实的工作进程，让它做到工程师正在执行长命令的地方。 */
async function runUntilCommand(engineer: Script['engineer']) {
  const t = await stack.newTask();
  await stack.worker().run();
  await t.answer({ action: 'approve' });
  output = '';
  const options = { dist, databaseUrl: stack.databaseUrl, masterKey: masterKey.toString('base64'), github: stack.fake.options, dataDir: stack.dataDir, sandbox: dockerOptions, script: { engineer }, leaseMs: LEASE_MS };
  child = spawn(process.execPath, [join(import.meta.dirname, 'worker-process.mjs'), JSON.stringify(options)], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', chunk => (output += String(chunk)));
  await vi.waitFor(async () => expect((await t.events()).findLast(e => e.type === 'command_started')?.command, output).toBe('sleep 45'), { timeout: 40_000, interval: 100 });
  return t;
}

const engineer = [writeFile('a.txt', 'good\n'), runCommand('sleep 45')];
const finish = { engineer: [submitTask()], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-001'])] };

/** 等租约过期后由另一个工作进程完成任务。 */
async function takeOver(t: Awaited<ReturnType<typeof runUntilCommand>>) {
  const next = stack.worker(finish);
  await vi.waitFor(async () => expect(await next.worker.fill()).toBe(1), { timeout: 15_000, interval: 200 });
  await next.worker.idle();
  expect(await t.get(), stack.logs.join('\n')).toMatchObject({ status: 'completed' });
  return next;
}
/** 提交没有重复，事件序号连续。 */
async function expectClean(t: Awaited<ReturnType<typeof runUntilCommand>>) {
  const log = git(join(stack.dataDir, 'tasks', t.id, 'repo.git'), 'log', '--format=%s', `crewdev/${t.id}`).trim().split('\n');
  expect(log).toEqual(['目标', expect.any(String)]);
  const events = await t.events();
  expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
  expect(events.filter(e => e.type === 'step_committed')).toHaveLength(1);
  expect(events.filter(e => e.type === 'task_finished')).toHaveLength(1);
}

it('kill -9：另一个工作进程接手，接着原来的对话做，不重复提交', async () => {
  const t = await runUntilCommand(engineer);
  // 租约还有效时，别的进程领不到
  expect(await stack.worker().worker.fill()).toBe(0);
  child!.kill('SIGKILL');
  const next = await takeOver(t);
  expect(next.calls[0]!.seen).toContain('a.txt');
  expect((await t.events()).map(e => e.type)).toContain('task_resumed');
  await expectClean(t);
});

it('旧进程被冻结，任务由别人完成后才醒来：它写不进任何内容，也不影响结果', async () => {
  const t = await runUntilCommand(engineer);
  child!.kill('SIGSTOP');
  await takeOver(t);
  const before = [await t.get(), await t.events(), await t.commands()];
  child!.kill('SIGCONT');
  await vi.waitFor(() => expect(output).toMatch(/已由其他工作进程接手|长时间无法续期/), { timeout: 15_000 });
  await new Promise(done => setTimeout(done, 1000));
  expect([await t.get(), await t.events(), await t.commands()]).toEqual(before);
  await expectClean(t);
});

it('旧进程在别人工作到一半时醒来：不会暂停或销毁对方正在使用的沙箱', async () => {
  const t = await runUntilCommand(engineer);
  child!.kill('SIGSTOP');
  const next = stack.worker({ ...finish, engineer: [runCommand('sleep 6'), submitTask()] , tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])] });
  await vi.waitFor(async () => expect(await next.worker.fill()).toBe(1), { timeout: 15_000, interval: 200 });
  await vi.waitFor(async () => expect((await t.events()).at(-1)).toMatchObject({ type: 'command_started', command: 'sleep 6' }), { timeout: 20_000, interval: 100 });
  child!.kill('SIGCONT');
  await next.worker.idle();
  expect(await t.get(), stack.logs.join('\n')).toMatchObject({ status: 'completed' });
  expect((await t.commands())[0]).toMatchObject({ command: 'sleep 6', exitCode: 0 });
  await expectClean(t);
});
