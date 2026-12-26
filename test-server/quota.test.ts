import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { setQuota } from '../src/server/quota.js';
import { submitTask, writeFile } from '../test/helpers.js';
import { MODEL } from './helpers.js';
import { startStack, type Stack } from './worker-kit.js';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'out', `test-dist-quota-${process.pid}`);
/** 模拟模型每次调用输入 100、输出 20 token，按价格是这么多美元。 */
const CALL = 0.000054;
let stack: Stack;

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  stack = await startStack();
});
afterEach(() => stack.db.asSystem(async query => {
  await query('delete from tasks');
  await query('delete from usage_records');
  await query('update users set quota = null');
}));
afterAll(async () => {
  await stack?.close();
  rmSync(dist, { recursive: true, force: true });
});

const limit = (value: number | null) => stack.db.asSystem(query => setQuota(query, 'alice', value));
type Task = Awaited<ReturnType<Stack['newTask']>>;
const quotaOf = async (t: Task) => (await t.alice.get('/api/quota')).body as { limit: number; used: number };

it('每次调用都记账，和任务的用量一致；删除任务后额度不会退回', async () => {
  const t = await stack.newTask();
  expect(await quotaOf(t)).toEqual({ limit: 10, used: 0 });
  await t.finish(stack.worker().run);
  const usage = (await t.events()).filter(e => e.type === 'usage');
  expect(usage.length).toBeGreaterThan(2);
  const { used } = await quotaOf(t);
  expect(used).toBeCloseTo(usage.length * CALL, 9);
  expect(used).toBeCloseTo(usage.at(-1).totalCost, 9);
  await stack.db.asSystem(query => query('delete from tasks'));
  expect((await quotaOf(t)).used).toBe(used);
});

it('额度用完：任务保存进度后停下；没有增加额度时不能继续，增加后接着做完', async () => {
  const t = await stack.newTask();
  const { run, calls } = stack.worker({ engineer: [writeFile('a.txt', 'good\n'), submitTask()] });
  await run();
  await t.answer({ action: 'approve' });
  // 产品经理用了一次，工程师再用一次就到上限
  await limit(CALL * 1.5);
  await run();
  const task = await t.get();
  expect(task).toMatchObject({ status: 'waiting', prompts: [{ kind: 'retry', payload: { error: expect.stringContaining('额度已用完') } }] });
  expect(calls.map(c => c.role)).toEqual(['productManager', 'engineer']);
  expect(await t.sandboxes()).toMatchObject([{ state: 'paused' }]);

  expect(await t.answer({ action: 'continue' })).toMatchObject({ status: 403, body: { error: { code: 'QUOTA_EXHAUSTED' } } });
  expect(await t.get()).toMatchObject({ status: 'waiting' });
  await limit(1);
  expect((await t.answer({ action: 'continue' })).status).toBe(200);
  await t.finish(run);
  expect(await t.get()).toMatchObject({ status: 'completed' });
  // 接着原来的对话，没有重写文件
  expect((await t.events()).filter(e => e.type === 'file_changed')).toHaveLength(1);
});

it('用户提高单个任务的上限，也不能超过总额度；同一用户的其他任务一起计算', async () => {
  const t = await stack.newTask();
  await stack.db.asSystem(query => query(`insert into usage_records (task_id, seq, user_id, model, cost) select 'other', 1, user_id, 'x', 5 from tasks where id = $1`, [t.id]));
  await limit(5);
  const { run, calls } = stack.worker();
  await run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'retry' }] });
  expect(calls).toEqual([]);
  const [repository] = (await t.alice.get('/api/repositories')).body;
  const refused = await t.alice.post('/api/tasks', { repositoryId: repository.id, request: 'x', model: MODEL, budget: { maxCost: 1000, maxTokens: null } });
  expect(refused).toMatchObject({ status: 403, body: { error: { code: 'QUOTA_EXHAUSTED' } } });
});

it('别人的用量不影响自己的额度', async () => {
  const t = await stack.newTask();
  await stack.db.asSystem(async query => {
    await query(`insert into users (github_id, login) values (999, 'heavy') on conflict do nothing`);
    await query(`insert into usage_records (task_id, seq, user_id, model, cost) select 'heavy', 1, id, 'x', 100 from users where login = 'heavy'`);
  });
  await stack.worker().run();
  expect(await t.get()).toMatchObject({ status: 'waiting', prompts: [{ kind: 'gate' }] });
});

it('管理命令：查看用量、单独设置、恢复默认；写错时不修改', async () => {
  const t = await stack.newTask();
  const admin = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(dist, 'server/admin.js'), 'user', ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], DATABASE_URL: stack.databaseUrl, PUBLIC_URL: 'https://crew.example.com', USER_QUOTA_USD: '10' } });
    return { status, stdout, stderr };
  };
  await stack.db.asSystem(query => query(`insert into usage_records (task_id, seq, user_id, model, cost) select id, 1, user_id, 'x', 1.25 from tasks where id = $1`, [t.id]));
  expect(admin('list').stdout).toContain('alice  已用 $1.2500 / $10.00（默认）  1 个任务');
  expect(admin('quota', 'Alice', '20.5')).toMatchObject({ status: 0 });
  expect((await quotaOf(t)).limit).toBe(20.5);
  expect(admin('quota', 'alice', '0')).toMatchObject({ status: 0 });
  expect(admin('list').stdout).toContain('已停用');
  expect(admin('quota', 'nobody', '5')).toMatchObject({ status: 1 });
  for (const args of [['quota', 'alice'], ['quota', 'alice', 'x'], ['quota', 'alice', '1e5'], ['quota', 'alice', '5', '6'], []]) expect([args.join(' '), admin(...args).status]).toEqual([args.join(' '), 2]);
  expect((await quotaOf(t)).limit).toBe(0);
  expect(admin('quota', 'alice', 'default')).toMatchObject({ status: 0 });
  expect((await quotaOf(t)).limit).toBe(10);
});
