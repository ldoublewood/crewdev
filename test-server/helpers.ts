import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { Accounts, type Registration } from '../src/server/accounts.js';
import { createApp } from '../src/server/app.js';
import { Database } from '../src/server/database.js';
import { GitHub } from '../src/server/github.js';
import type { LocalGitHub } from '../src/demo/local-github.js';

export const ORIGIN = 'http://crew.test';
export const MODEL = 'deepseek/deepseek-v4-flash';
export const DEFAULT_QUOTA = 10;

/** 建立一个独立的数据库。连接用的是普通用户而不是超级用户，和正式部署一样。 */
export async function createDatabase() {
  const admin = new pg.Client({ connectionString: inject('databaseUrl') });
  await admin.connect();
  const name = `t_${randomBytes(6).toString('hex')}`;
  await admin.query(`create role ${name} login createrole password 'test'`);
  // 这个角色由整个数据库服务共用，提前建好，免得几个测试文件同时创建。
  await admin.query(`do $$ begin create role crewdev_user nologin; exception when duplicate_object or unique_violation then null; end $$`);
  await admin.query(`grant crewdev_user to ${name} with admin option`);
  await admin.query(`create database ${name} owner ${name}`);
  const url = new URL(inject('databaseUrl'));
  url.username = name;
  url.password = 'test';
  url.pathname = `/${name}`;
  const db = new Database(url.href);
  await db.migrate();
  return {
    db,
    url: url.href,
    drop: async () => {
      await db.close().catch(() => undefined);
      await admin.query(`drop database ${name} with (force)`);
      await admin.query(`drop owned by ${name}`).catch(() => undefined);
      await admin.query(`drop role ${name}`).catch(() => undefined);
      await admin.end();
    },
  };
}

export function createServer(db: Database, fake: LocalGitHub, { registration = { mode: 'closed', allowedLogins: ['alice', 'bob'] }, publicUrl = ORIGIN, webDir, models = [MODEL] }: { models?: string[]; registration?: Registration; publicUrl?: string; webDir?: string } = {}) {
  const github = new GitHub(fake.options);
  const logs: string[] = [];
  const app = createApp({ db, accounts: new Accounts(db, registration), github, models, defaultQuota: DEFAULT_QUOTA, publicUrl, webDir, installUrl: 'https://github.com/apps/test/installations/new', log: message => logs.push(message) });

  /** 走完真实的登录流程，返回一个已登录的客户端。 */
  const logIn = async (login: string, invite = '') => {
    const start = await app.request(`/auth/login?${new URLSearchParams({ invite })}`);
    const callback = fake.authorize(start.headers.get('location')!, login);
    const done = await app.request(callback, { headers: { cookie: cookies(start) } });
    if (done.status !== 302) throw Object.assign(new Error(await done.text()), { status: done.status });
    const refused = new URL(done.headers.get('location')!, ORIGIN).searchParams.get('refused');
    if (refused) throw Object.assign(new Error(refused), { refused });
    return client(cookies(done));
  };
  const client = (cookie: string) => {
    const send = async (method: string, path: string, body?: unknown) => {
      const response = await app.request(path, { method, headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await response.text();
      const isJson = response.headers.get('content-type')?.includes('json');
      return { status: response.status, body: (isJson ? JSON.parse(text) : text) as any };
    };
    return {
      cookie,
      get: (path: string) => send('GET', path),
      post: (path: string, body?: unknown) => send('POST', path, body ?? {}),
      put: (path: string, body: unknown) => send('PUT', path, body),
      delete: (path: string) => send('DELETE', path),
    };
  };
  return { app, github, logs, logIn };
}
export type Client = Awaited<ReturnType<ReturnType<typeof createServer>['logIn']>>;

function cookies(response: Response): string {
  return response.headers.getSetCookie().map(c => c.split(';')[0]).filter(c => !c!.endsWith('=')).join('; ');
}
