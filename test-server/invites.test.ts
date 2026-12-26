import { execFileSync, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startLocalGitHub, type LocalGitHub } from '../src/demo/local-github.js';
import { createInvites, listInvites, revokeInvite } from '../src/server/invites.js';
import { createDatabase, createServer } from './helpers.js';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'out', `test-dist-invites-${process.pid}`);
let database: Awaited<ReturnType<typeof createDatabase>>;
let fake: LocalGitHub;
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  [database, fake] = await Promise.all([createDatabase(), startLocalGitHub()]);
  server = createServer(database.db, fake, { registration: { mode: 'invite', allowedLogins: ['alice'] } });
});
afterEach(() => database.db.asSystem(async query => {
  await query('delete from users');
  await query('delete from invites');
}));
afterAll(async () => {
  await fake?.close();
  await database?.drop();
  rmSync(dist, { recursive: true, force: true });
});

const create = async (days = 30) => (await database.db.asSystem(query => createInvites(query, { count: 1, days, note: '' })))[0]!;
const invites = () => database.db.asSystem(listInvites);
const users = async () => (await database.db.asSystem(query => query<{ login: string }>('select login from users order by login'))).map(u => u.login);

describe('凭邀请码注册', () => {
  it('没有邀请码不能注册，也不留下账号；名单里的人不需要', async () => {
    await expect(server.logIn('bob')).rejects.toMatchObject({ refused: 'invite-required' });
    await expect(server.logIn('bob', 'BBBB-BBBB-BBBB')).rejects.toMatchObject({ refused: 'invite-invalid' });
    expect(await users()).toEqual([]);
    await server.logIn('alice');
    expect(await users()).toEqual(['alice']);
  });

  it('一个邀请码只能注册一个用户；注册后登录不再需要，也不会用掉别的邀请码', async () => {
    const [first, second] = [await create(), await create()];
    // 小写、空格、漏掉连字符都可以
    await server.logIn('bob', ` ${first.toLowerCase().replaceAll('-', ' ')} `);
    expect(await invites()).toMatchObject([{ status: 'used', usedBy: 'bob' }, { status: 'unused' }]);
    await expect(server.logIn('mallory', first)).rejects.toMatchObject({ refused: 'invite-invalid' });
    await server.logIn('bob');
    await server.logIn('bob', second);
    expect((await invites())[1]).toMatchObject({ status: 'unused' });
    expect(await users()).toEqual(['bob']);
  });

  it('多人同时使用同一个邀请码，只有一个成功', async () => {
    const names = Array.from({ length: 6 }, (_, i) => `user${i}`);
    names.forEach((name, i) => (fake.users[name] = 900 + i));
    const code = await create();
    const results = await Promise.allSettled(names.map(name => server.logIn(name, code)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await users()).toHaveLength(1);
  });

  it('过期、作废的邀请码不能用；用过的不能作废，账号删除后也不能再用', async () => {
    const [expired, revoked, used] = [await create(), await create(), await create()];
    const [a, b, c] = await invites();
    await database.db.asSystem(async query => {
      await query(`update invites set expires_at = now() - interval '1 second' where id = $1`, [a!.id]);
      expect(await revokeInvite(query, b!.id)).toBe(true);
    });
    for (const code of [expired, revoked]) await expect(server.logIn('bob', code)).rejects.toMatchObject({ refused: 'invite-invalid' });
    await server.logIn('bob', used);
    await database.db.asSystem(async query => {
      expect(await revokeInvite(query, c!.id)).toBe(false);
      await query('delete from users');
    });
    await expect(server.logIn('bob', used)).rejects.toMatchObject({ refused: 'invite-invalid' });
    expect((await invites()).map(i => i.status)).toEqual(['expired', 'revoked', 'used']);
  });

  it('数据库里没有邀请码原文，网页接口的身份也读不到邀请码表', async () => {
    const code = await create();
    const [row] = await database.db.asSystem(query => query<{ x: string }>('select invites::text as x from invites'));
    expect(row!.x).not.toContain(code.replaceAll('-', ''));
    expect(row!.x).not.toContain(Buffer.from(code.replaceAll('-', '')).toString('hex'));
    await expect(database.db.asUser('00000000-0000-0000-0000-000000000000', query => query('select * from invites'))).rejects.toThrow('permission denied');
  });

  it('改成开放注册后不再需要邀请码；关闭注册后，已注册的人也要在名单里', async () => {
    await createServer(database.db, fake, { registration: { mode: 'open' } }).logIn('bob');
    expect((await (await server.app.request('/auth/options')).json())).toEqual({ needsInvite: true });
    await expect(createServer(database.db, fake, { registration: { mode: 'closed', allowedLogins: [] } }).logIn('bob')).rejects.toMatchObject({ refused: 'closed' });
  });
});

describe('管理命令', () => {
  const admin = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(dist, 'server/admin.js'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], DATABASE_URL: database.url, PUBLIC_URL: 'https://crew.example.com' } });
    return { status, stdout, stderr };
  };

  it('生成、查看、作废；生成的邀请码可以真的用来注册', async () => {
    const created = admin('invite', 'create', '--count', '2', '--days', '7', '--note', '老同事');
    expect(created).toMatchObject({ status: 0, stderr: '' });
    const lines = [...created.stdout.matchAll(/^([A-Z]{4}-[A-Z]{4}-[A-Z]{4})   https:\/\/crew\.example\.com\/\?invite=\1$/gm)];
    expect(lines).toHaveLength(2);
    await server.logIn('bob', lines[0]![1]);
    const [used, unused] = await invites();
    const list = admin('invite', 'list').stdout;
    expect(list).toContain(`${used!.id}  已使用  使用者 bob  老同事`);
    expect(list).toMatch(new RegExp(`${unused!.id}  未使用  有效期到 \\d{4}-\\d\\d-\\d\\d  老同事`));
    // 列表里不显示邀请码
    expect(list).not.toContain(lines[1]![1]);
    expect(admin('invite', 'revoke', String(unused!.id))).toMatchObject({ status: 0 });
    expect(admin('invite', 'revoke', String(used!.id))).toMatchObject({ status: 1 });
  });

  it('参数写错时显示用法，不生成邀请码', async () => {
    for (const args of [[], ['invite'], ['invite', 'create', '--count', '0'], ['invite', 'create', '--count', 'x'], ['invite', 'create', '--dayz', '3'], ['invite', 'create', '5'], ['invite', 'revoke', 'x']]) {
      const { status, stderr } = admin(...args);
      expect([args.join(' '), status]).toEqual([args.join(' '), 2]);
      expect(stderr).toContain('用法');
    }
    expect(await invites()).toEqual([]);
  });
});
