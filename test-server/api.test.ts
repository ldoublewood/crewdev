import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertRegistrationIsSafe } from '../src/server/accounts.js';
import { startLocalGitHub, type LocalGitHub } from '../src/demo/local-github.js';
import { createDatabase, createServer, MODEL, ORIGIN, type Client } from './helpers.js';

let database: Awaited<ReturnType<typeof createDatabase>>;
let fake: LocalGitHub;
let server: ReturnType<typeof createServer>;
let alice: Client;
let bob: Client;

beforeAll(async () => {
  [database, fake] = await Promise.all([createDatabase(), startLocalGitHub()]);
  fake.repositories.push(
    { id: 1, installation: 11, fullName: 'alice/app', path: '/nonexistent', access: { alice: 'admin' } },
    { id: 2, installation: 12, fullName: 'bob/app', path: '/nonexistent', access: { bob: 'admin' } },
  );
  server = createServer(database.db, fake);
  [alice, bob] = await Promise.all([server.logIn('alice'), server.logIn('bob')]);
});
afterAll(async () => {
  await fake?.close();
  await database?.drop();
});

const repositoryOf = async (client: Client) => (await client.get('/api/repositories')).body[0].id as string;
const newTask = async (client: Client) => {
  const { status, body } = await client.post('/api/tasks', { repositoryId: await repositoryOf(client), request: '机密需求', model: 'deepseek/deepseek-v4-flash' });
  expect(status).toBe(201);
  return body.id as string;
};
/** 给任务填上各种数据，并让它停在一个等待确认的事项上。 */
const fillTask = (taskId: string) =>
  database.db.asSystem(async query => {
    for (const key of ['report.md', 'patch', 'documents/requirements', 'checkpoint']) await query('insert into task_state select id, user_id, $2, $3 from tasks where id = $1', [taskId, key, '"机密内容"']);
    for (const log of ['events', 'commands']) for (const seq of [1, 2, 3]) await query('insert into task_log select id, user_id, $2, $3, $4 from tasks where id = $1', [taskId, log, seq, `{"type":"机密内容${seq}"}`]);
    await query(`insert into prompts (task_id, user_id, id, kind, payload) select id, user_id, 'p1', 'approval', '{"command":"机密内容"}' from tasks where id = $1`, [taskId]);
    await query(`update tasks set status = 'waiting' where id = $1`, [taskId]);
  });

describe('登录', () => {
  it('没有登录时所有接口都拒绝', async () => {
    for (const path of ['/api/me', '/api/tasks', '/api/repositories', '/api/quota', '/api/tasks/x/events']) expect((await server.app.request(path)).status).toBe(401);
    expect((await server.app.request('/api/me', { headers: { cookie: 'session=伪造'.replace('伪造', 'x'.repeat(43)) } })).status).toBe(401);
  });

  it('不在名单里的用户不能登录，也不留下账号', async () => {
    await expect(server.logIn('mallory')).rejects.toMatchObject({ refused: 'closed' });
    expect(await database.db.asSystem(query => query(`select 1 from users where login = 'mallory'`))).toEqual([]);
  });

  it('state 不匹配或缺少登录 cookie 时拒绝，授权码不能重复使用', async () => {
    const start = await server.app.request('/auth/login');
    const cookie = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const callback = fake.authorize(start.headers.get('location')!, 'alice');
    expect((await server.app.request(callback)).status).toBe(400);
    expect((await server.app.request(callback.replace(/state=.*/, 'state=x'), { headers: { cookie } })).status).toBe(400);
    expect((await server.app.request(callback, { headers: { cookie } })).status).toBe(302);
    expect((await server.app.request(callback, { headers: { cookie } })).status).toBe(502);
  });

  it('会话令牌只存哈希，cookie 脚本读不到；退出后立即失效', async () => {
    const client = await server.logIn('alice');
    const token = client.cookie.split('=')[1]!;
    const stored = await database.db.asSystem(query => query<{ all: string }>(`select string_agg(sessions::text, '') as all from sessions`));
    expect(stored[0]!.all).not.toContain(token);
    expect(stored[0]!.all).not.toContain(Buffer.from(token).toString('hex'));
    expect((await client.post('/auth/logout')).status).toBe(200);
    expect((await client.get('/api/me')).status).toBe(401);
    expect((await alice.get('/api/me')).body.login).toBe('alice');
  });

  it('其他网站发起的修改请求被拒绝', async () => {
    for (const origin of ['https://evil.example', undefined]) {
      const response = await server.app.request('/api/tasks/x/cancel', { method: 'POST', headers: { cookie: alice.cookie, ...(origin ? { origin } : {}) } });
      expect(response.status).toBe(403);
    }
  });

  it('只列出授权给 App 的仓库，即使 GitHub 返回了账号下的全部仓库', async () => {
    const extra = Array.from({ length: 150 }, (_, i) => ({ id: 1000 + i, installation: 11, fullName: `alice/other-${i}`, path: '', access: { alice: 'admin' as const }, notGranted: true }));
    fake.repositories.push(...extra);
    const client = await server.logIn('alice');
    fake.repositories.splice(-extra.length);
    expect((await client.get('/api/repositories')).body).toMatchObject([{ fullName: 'alice/app' }]);
  });

  it('撤销授权的仓库在下次登录后不能再用', async () => {
    fake.repositories.push({ id: 3, installation: 11, fullName: 'alice/old', path: '', access: { alice: 'admin' } });
    const client = await server.logIn('alice');
    const old = (await client.get('/api/repositories')).body.find((r: any) => r.fullName === 'alice/old');
    fake.repositories.pop();
    await server.logIn('alice');
    expect((await client.get('/api/repositories')).body).toHaveLength(1);
    expect((await client.post('/api/tasks', { repositoryId: old.id, request: 'x', model: 'deepseek/deepseek-v4-flash' })).status).toBe(404);
  });
});

describe('公开注册', () => {
  it('使用 Docker 沙箱时拒绝开放注册', () => {
    expect(() => assertRegistrationIsSafe({ mode: 'open' }, { name: 'docker', safeForStrangers: false })).toThrow('不能开放公开注册');
    expect(() => assertRegistrationIsSafe({ mode: 'open' }, { name: 'e2b', safeForStrangers: true })).not.toThrow();
    expect(() => assertRegistrationIsSafe({ mode: 'closed', allowedLogins: [] }, { name: 'docker', safeForStrangers: false })).not.toThrow();
  });
});

describe('任务', () => {
  it('只能选用平台提供的模型；字段都要合法', async () => {
    const repositoryId = await repositoryOf(alice);
    for (const model of ['openai/gpt', 'deepseek/other']) expect((await alice.post('/api/tasks', { repositoryId, request: 'x', model })).body.error.code).toBe('MODEL_UNAVAILABLE');
    expect((await alice.post('/api/tasks', { repositoryId, request: 'x', model: MODEL, status: 'completed' })).status).toBe(400);
    expect((await alice.post('/api/tasks', { repositoryId, request: ' ', model: MODEL })).status).toBe(400);
    expect((await alice.get('/api/me')).body.models).toEqual([MODEL]);
  });

  it('平台没有配置模型时，说明要由管理员处理', async () => {
    const client = await createServer(database.db, fake, { models: [] }).logIn('alice');
    const { body } = await client.post('/api/tasks', { repositoryId: await repositoryOf(client), request: 'x', model: MODEL });
    expect(body.error).toMatchObject({ code: 'MODEL_UNAVAILABLE', message: expect.stringContaining('管理员') });
  });

  it('事件从指定的序号之后补齐', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    expect((await alice.get(`/api/tasks/${id}/events?after=1`)).body).toEqual([{ seq: 2, type: '机密内容2' }, { seq: 3, type: '机密内容3' }]);
  });

  it('同一件事只能处理一次：同时答复时只有一个成功', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    const answers = await Promise.all(Array.from({ length: 8 }, () => alice.post(`/api/tasks/${id}/prompts/p1/answer`, { decision: 'once' })));
    expect(answers.map(a => a.status).sort()).toEqual([200, ...Array(7).fill(409)]);
    expect((await alice.get(`/api/tasks/${id}`)).body).toMatchObject({ status: 'queued', prompts: [] });
  });

  it('答复的内容必须与事项相符', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    for (const answer of [{ action: 'approve' }, { decision: 'yes' }, {}]) expect((await alice.post(`/api/tasks/${id}/prompts/p1/answer`, answer)).status).toBe(400);
    expect((await alice.get(`/api/tasks/${id}`)).body.prompts).toHaveLength(1);
  });

  it('已经取消的任务不能再答复，已经结束的不能取消', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    expect((await alice.post(`/api/tasks/${id}/cancel`)).status).toBe(200);
    expect((await alice.post(`/api/tasks/${id}/prompts/p1/answer`, { decision: 'once' })).status).toBe(409);
    await database.db.asSystem(query => query(`update tasks set status = 'cancelled' where id = $1`, [id]));
    expect((await alice.post(`/api/tasks/${id}/cancel`)).status).toBe(409);
  });
});

describe('用户之间互相隔离', () => {
  it('乙不能读取或操作甲的任务、代码、日志、报告和确认事项，结果与任务不存在时相同', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    const paths = ['', '/events', '/commands', '/report', '/patch', '/documents/requirements'];
    for (const path of paths) {
      expect((await alice.get(`/api/tasks/${id}${path}`)).status).toBe(200);
      const [denied, missing] = [await bob.get(`/api/tasks/${id}${path}`), await bob.get(`/api/tasks/20260101-000000${path}`)];
      expect(denied.status).toBe(404);
      expect(denied).toEqual(missing);
    }
    expect((await bob.post(`/api/tasks/${id}/prompts/p1/answer`, { decision: 'once' })).status).toBe(404);
    expect((await bob.post(`/api/tasks/${id}/cancel`)).status).toBe(404);
    expect(JSON.stringify((await bob.get('/api/tasks')).body)).not.toContain('机密');
    expect((await alice.get(`/api/tasks/${id}`)).body).toMatchObject({ status: 'waiting', cancelRequested: false, prompts: [{ id: 'p1' }] });
  });

  it('乙看不到、也用不了甲的仓库', async () => {
    expect((await bob.get('/api/repositories')).body).toMatchObject([{ fullName: 'bob/app' }]);
    expect((await bob.post('/api/tasks', { repositoryId: await repositoryOf(alice), request: 'x', model: MODEL })).status).toBe(404);
  });

  it('每个带任务编号的接口都检查过归属', async () => {
    // 从实际注册的路由生成，以后新增接口时漏了检查，这里会失败
    const id = await newTask(alice);
    await fillTask(id);
    const routes = server.app.routes.filter(r => r.path.includes('/tasks/:id') && r.method !== 'ALL');
    expect(routes.length).toBeGreaterThanOrEqual(8);
    for (const { method, path } of routes) {
      const url = path.replace(':id', id).replace(':promptId', 'p1').replace(':name', 'requirements');
      const response = await server.app.request(url, { method, headers: { cookie: bob.cookie, origin: ORIGIN, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{"decision":"once"}' }) });
      expect([path, response.status]).toEqual([path, 404]);
    }
  });

  it('即使查询漏写了用户条件，数据库也只返回自己的数据，并拒绝写入别人名下', async () => {
    const id = await newTask(alice);
    await fillTask(id);
    await database.db.asSystem(query => query(`insert into usage_records (task_id, seq, user_id, model, cost) select id, 1, user_id, 'x', 0.5 from tasks where id = $1`, [id]));
    const bobId = (await bob.get('/api/me')).body.id;
    await database.db.asUser(bobId, async query => {
      for (const table of ['task_state', 'task_log', 'prompts']) expect(await query(`select * from ${table}`)).toEqual([]);
      expect(await query('select id from tasks where id = $1', [id])).toEqual([]);
      expect(await query('select cost from usage_records')).toEqual([]);
      expect(await query('select login from users')).toEqual([{ login: 'bob' }]);
      expect(await query('update tasks set cancel_requested = true where id = $1 returning id', [id])).toEqual([]);
    });
    const attempt = (sql: string, values: unknown[] = []) => database.db.asUser(bobId, query => query(sql, values));
    const [repo] = (await alice.get('/api/repositories')).body;
    await expect(attempt(`insert into tasks (id, user_id, repository_id, request, mode, config) values ('x', $1, $2, '', 'lite', '{}')`, [bobId, repo.id])).rejects.toThrow('foreign key');
    // 网页接口使用的身份读不到会话，也改不了租约、额度和用量
    for (const sql of ['select * from sessions', 'update users set quota = 1000', 'delete from usage_records', 'update usage_records set cost = 0', 'select lease_token from tasks', 'update tasks set lease_token = null', 'delete from tasks', `insert into task_state values ('x', '${bobId}', 'k', 'v')`]) {
      await expect(attempt(sql)).rejects.toThrow('permission denied');
    }
    // 没有指定用户时什么都看不到
    await database.db.asSystem(async query => {
      await query('set local role crewdev_user');
      expect(await query('select id from tasks')).toEqual([]);
    });
  });
});
