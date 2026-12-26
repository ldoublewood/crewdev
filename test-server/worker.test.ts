import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { git, runCommand, submitTask, writeFile } from '../test/helpers.js';
import { docker } from '../test-sandbox/providers.js';
import { claim, startStack, USER_KEY, type Stack } from './worker-kit.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(() => stack?.close());
afterEach(async () => {
  await stack.db.asSystem(query => query('delete from tasks'));
  await stack.worker().worker.sweep();
});

it('从新建到完成：两次等待期间沙箱都已暂停，答复后接着做；全程找不到任何密钥', async () => {
  // 用 [x] 这样的写法，免得搜到这条命令自己
  const search = `env; cat /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' '\\n'; grep -rIl -e '[x]-access-token' -e 'gh[s]_' -e 'sk-[u]ser' / --exclude-dir=proc --exclude-dir=sys 2>/dev/null; true`;
  const t = await stack.newTask(repo => writeFileSync(join(repo, 'old.txt'), 'x'));
  const { run, calls } = stack.worker({
    engineer: [
      runCommand(search),
      writeFile('a.txt', `good\n泄露的 ${USER_KEY} 和 ghp_${'a'.repeat(36)}\n`),
      runCommand('cat a.txt'),
      runCommand('rm old.txt'),
      submitTask(),
    ],
    tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-004'])],
  });
  await run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'gate', payload: { kind: 'confirm-requirements' } }] });
  expect(await t.sandboxes()).toMatchObject([{ state: 'paused' }]);

  expect((await t.answer({ action: 'approve' })).status).toBe(200);
  await run();
  // 搜索整个沙箱的命令要读取任务目录之外的内容，需要用户同意
  expect(await t.get()).toMatchObject({ prompts: [{ payload: { command: search } }] });
  await t.answer({ decision: 'once' });
  await run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'approval', payload: { command: 'rm old.txt' } }] });
  expect(await t.sandboxes()).toMatchObject([{ state: 'paused' }]);
  const before = calls.length;

  await t.answer({ decision: 'once' });
  await run();
  expect(await t.get()).toMatchObject({ status: 'completed', error: null, prompts: [] });
  expect(await t.sandboxes()).toEqual([]);
  expect(calls[before]!.seen).toContain('用户决定，现在已有结果');
  const events = await t.events();
  expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
  expect(events.at(-1)).toMatchObject({ type: 'task_finished', status: 'completed' });
  expect(await t.text('report')).toContain('建议合并');
  // 工程师中途等过用户，耗时从第一次开始算，不会因为恢复而清零
  const { usage } = (await t.alice.get(`/api/tasks/${t.id}/report.json`)).body;
  const at = (type: string) => Date.parse(events.find(e => e.type === type && e.role === 'engineer').at);
  expect(usage.roles.find((r: any) => r.role === 'engineer').seconds).toBeCloseTo((at('role_finished') - at('role_started')) / 1000);
  expect(await t.text('patch')).toMatch(/deleted file[\s\S]*old\.txt/);

  // 沙箱里：环境变量、进程和文件中都没有密钥
  const found = (await t.commands())[0].stdout as string;
  expect(found).toContain('PATH=');
  expect(found).not.toMatch(/x-access-token|ghs_|sk-user|DEEPSEEK|DATABASE/);
  // 数据库、磁盘和日志里：没有密钥明文，命令输出里的也已去除
  const secrets = [USER_KEY, `ghp_${'a'.repeat(36)}`, ...stack.fake.issuedTokens()];
  const tables = await stack.db.asSystem(query => query<{ t: string }>(`select format('%I.%I', schemaname, tablename) as t from pg_tables where schemaname in ('public', 'mastra')`));
  let dump = stack.logs.join('\n');
  for (const { t: table } of tables) dump += JSON.stringify(await stack.db.asSystem(query => query(`select x::text from ${table} x`)));
  expect(dump).toContain('泄露的 [已隐藏] 和 [已隐藏]');
  for (const secret of secrets) {
    expect(dump).not.toContain(secret);
    expect(dump).not.toContain(Buffer.from(`x-access-token:${secret}`).toString('base64'));
  }
  const files = spawnSync('grep', ['-rlaE', ['x-access-token', 'extraHeader', ...stack.fake.issuedTokens()].join('|'), stack.dataDir], { encoding: 'utf8' });
  expect(files).toMatchObject({ status: 1, stdout: '' });
});

describe('取消', () => {
  it('正在等待确认时取消：沙箱被销毁，已有记录保留', async () => {
    const t = await stack.newTask();
    const { run } = stack.worker();
    await run();
    expect(await t.sandboxes()).toHaveLength(1);
    await t.cancel();
    await run();
    expect(await t.get()).toMatchObject({ status: 'cancelled', prompts: [] });
    expect(await t.sandboxes()).toEqual([]);
    expect((await t.events()).map(e => e.type)).toContain('role_finished');
    await run();
    expect(await t.get()).toMatchObject({ status: 'cancelled' });
  });

  it('正在执行命令时取消：很快停下，不再调用模型', async () => {
    const t = await stack.newTask();
    const { run, worker, calls } = stack.worker({ engineer: [runCommand('sleep 60')] });
    await run();
    await t.answer({ action: 'approve' });
    await worker.fill();
    await vi.waitFor(async () => expect((await t.events()).at(-1).type).toBe('command_started'), 30_000);
    expect(await t.get()).toMatchObject({ status: 'running' });
    const [before, started] = [calls.length, Date.now()];
    await t.cancel();
    await worker.idle();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await t.get()).toMatchObject({ status: 'cancelled' });
    expect(await t.sandboxes()).toEqual([]);
    expect(calls).toHaveLength(before);
  });
});

it('后台正常停机：保存进度并交还任务，重启后接着原来的对话做', async () => {
  const t = await stack.newTask();
  const first = stack.worker({ engineer: [writeFile('a.txt', 'good\n'), runCommand('sleep 60')] });
  await first.run();
  await t.answer({ action: 'approve' });
  await first.worker.fill();
  await vi.waitFor(async () => expect((await t.events()).at(-1).type).toBe('command_started'), 30_000);
  await first.worker.stop();
  expect(await t.get()).toMatchObject({ status: 'queued' });
  expect(await t.sandboxes()).toMatchObject([{ state: 'paused' }]);
  const second = stack.worker({ engineer: [submitTask()], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-001'])] });
  await second.run();
  expect(await t.get()).toMatchObject({ status: 'completed' });
  expect(second.calls[0]!.seen).toContain('a.txt');
});

it('模型接口出错：停下来请用户处理，继续后完成', async () => {
  const t = await stack.newTask();
  let broken = true;
  const { MastraLanguageModelV2Mock } = await import('@mastra/core/test-utils/llm-mock');
  const { createDemoModel } = await import('../src/engine/models/demo-model.js');
  const { run } = stack.worker({}, {
    resolveModel: () => role => new MastraLanguageModelV2Mock({
      doStream: async options => {
        if (broken) throw Object.assign(new Error(`余额不足 ${USER_KEY}`), { statusCode: 402 });
        return createDemoModel(role, 0).doStream(options);
      },
    }),
  });
  await run();
  const task = await t.get();
  expect(task).toMatchObject({ status: 'waiting', prompts: [{ kind: 'retry' }] });
  expect(task.prompts[0].payload.error).toContain('余额不足 [已隐藏]');
  broken = false;
  await t.answer({ action: 'continue' });
  await run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'gate' }] });
});

it('达到费用上限：暂停并说明已用多少，提高上限后继续', async () => {
  // 模拟模型每次调用输入 100、输出 20 token，按价格约 0.000054 美元
  const t = await stack.newTask(undefined, { budget: { maxCost: 0.0001, maxTokens: null } });
  const { run, calls } = stack.worker({ engineer: [writeFile('a.txt', 'good\n'), submitTask()] });
  await run();
  await t.answer({ action: 'approve' });
  await run();
  const task = await t.get();
  expect(task).toMatchObject({ status: 'waiting', prompts: [{ kind: 'budget', payload: { limits: { maxCost: 0.0001 } } }] });
  expect(task.prompts[0].payload.cost).toBeGreaterThanOrEqual(0.0001);
  expect(await t.sandboxes()).toMatchObject([{ state: 'paused' }]);
  const before = calls.length;
  await t.answer({ action: 'raise', limits: { maxCost: 1, maxTokens: null } });
  await run();
  expect(calls.length).toBeGreaterThan(before);
  expect(await t.get()).toMatchObject({ status: 'completed' });
});

it('密钥被删除后：停下来请用户重新填写，不会改用后台环境变量里的密钥', async () => {
  vi.stubEnv('DEEPSEEK_API_KEY', 'sk-platform-key-0123456789abcdef');
  const t = await stack.newTask();
  await t.alice.delete('/api/model-keys/deepseek');
  const network = vi.spyOn(globalThis, 'fetch');
  await stack.worker({}, { resolveModel: undefined }).run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'retry' }] });
  expect(network.mock.calls.map(([url]) => String(url)).filter(url => url.includes('deepseek'))).toEqual([]);
  network.mockRestore();
  vi.unstubAllEnvs();
});

it('用户已经失去仓库权限：拒绝执行，不创建沙箱', async () => {
  const t = await stack.newTask();
  stack.fake.repositories[0]!.access['alice'] = 'none';
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ status: 'failed', error: expect.stringContaining('没有权限') });
  expect(await t.sandboxes()).toEqual([]);
});

it('空仓库：一开始就停下并说明，不调用模型', async () => {
  const t = await stack.newTask();
  git(t.repo, 'checkout', '-q', '--orphan', 'empty');
  git(t.repo, 'branch', '-D', 'main');
  const { run, calls } = stack.worker();
  await run();
  expect(await t.get()).toMatchObject({ status: 'failed', error: expect.stringContaining('还没有任何提交') });
  expect(calls).toEqual([]);
  expect(await t.sandboxes()).toEqual([]);
});

it('App 在新建任务后失去了仓库授权：说明原因和处理办法', async () => {
  const t = await stack.newTask();
  stack.fake.repositories[0]!.notGranted = true;
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ status: 'failed', error: expect.stringContaining('重新选择仓库') });
});

it('GitHub 令牌只限一个仓库、只读', async () => {
  await stack.newTask();
  await stack.worker().run();
  expect(stack.fake.grants().at(-1)).toEqual({ ids: [1], permissions: { contents: 'read', metadata: 'read' } });
});

it('反复失联的任务不会无限重试', async () => {
  const t = await stack.newTask();
  await stack.db.asSystem(query => query(`update tasks set crashes = 4, status = 'running', lease_token = gen_random_uuid(), lease_until = now() - interval '1 second'`));
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ status: 'failed', error: expect.stringContaining('连续 5 次') });
});

it('清理没有对应任务的沙箱，保留正在使用的', async () => {
  const t = await stack.newTask();
  const { run, worker } = stack.worker();
  await run();
  const [used] = await t.sandboxes();
  const orphans = await Promise.all([docker.create({ labels: { 'crew.task': '20260101-000000' } }), docker.create({ labels: { 'crew.task': t.id } })]);
  expect((await worker.sweep()).sort()).toEqual(orphans.map(o => o.id).sort());
  expect(await docker.list({})).toMatchObject([{ id: used!.id }]);
});
