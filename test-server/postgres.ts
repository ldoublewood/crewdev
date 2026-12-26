import { execFileSync } from 'node:child_process';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** 启动一个临时的 PostgreSQL，测试结束后删除。设置 TEST_DATABASE_URL 可以改用已有的数据库服务。 */
export default async function setup(project: TestProject) {
  const existing = process.env['TEST_DATABASE_URL'];
  if (existing) {
    project.provide('databaseUrl', existing);
    return;
  }
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  const id = docker('run', '--detach', '--rm', '--label', 'crew.namespace=crewdev-pg', '--env', 'POSTGRES_PASSWORD=test', '--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data', 'postgres:16');
  try {
    const url = `postgres://postgres:test@${docker('port', id, '5432/tcp').split('\n')[0]}/postgres`;
    for (let attempt = 0; ; attempt++) {
      const client = new pg.Client({ connectionString: url });
      try {
        await client.connect();
        await client.query('select 1');
        break;
      } catch (error) {
        if (attempt > 100) throw error;
        await new Promise(done => setTimeout(done, 200));
      } finally {
        await client.end().catch(() => undefined);
      }
    }
    project.provide('databaseUrl', url);
  } catch (error) {
    docker('rm', '--force', '--volumes', id);
    throw error;
  }
  return () => void docker('rm', '--force', '--volumes', id);
}
