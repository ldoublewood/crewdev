import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { PostgresStore } from '@mastra/pg';
import type { Role } from '../src/engine/config/config.js';
import { createDemoModel, toolCallStream } from '../src/engine/models/demo-model.js';
import type { Registration } from '../src/server/accounts.js';
import { Worker, type WorkerOptions } from '../src/server/worker.js';
import { git, goodRequirements, makeRepo, type Script } from '../test/helpers.js';
import { destroyAll, docker } from '../test-sandbox/providers.js';
import { startLocalGitHub } from '../src/demo/local-github.js';
import { createDatabase, createServer, DEFAULT_QUOTA } from './helpers.js';

export const PLATFORM_KEY = 'sk-platform-secret-0123456789abcdef';
export const requirements = [{ tool: 'submit_requirements', input: goodRequirements }];
export const claim = (status: string, evidence: string[] = []) => ({ tool: 'submit_verification', input: { results: [{ criterionId: 'AC-1', status, evidence, notes: '' }] } });

/** 一整套后台：数据库、模拟的 GitHub、接口、真实的 Docker 沙箱，和一个已登录的用户。 */
export async function startStack() {
  const [database, fake] = await Promise.all([createDatabase(), startLocalGitHub()]);
  const { db } = database;
  const dataDir = mkdtempSync(join(tmpdir(), 'crew-server-'));
  const progress = new PostgresStore({ id: 'test', pool: db.pool, schemaName: 'mastra' });
  await progress.init();
  const server = createServer(db, fake);
  const logs: string[] = [];

  return {
    ...server,
    db,
    databaseUrl: database.url,
    fake,
    dataDir,
    logs,
    /** 新建一个仓库和一个任务，返回操作它的方法。 */
    async newTask(files: (repo: string) => void = () => {}, body: object = {}) {
      const { repo } = makeRepo();
      files(repo);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-qm', 'files', '--allow-empty');
      fake.repositories.splice(0, Infinity, { id: 1, installation: 11, fullName: 'alice/app', path: repo, access: { alice: 'admin' } });
      const alice = await server.logIn('alice');
      const [repository] = (await alice.get('/api/repositories')).body;
      const { id } = (await alice.post('/api/tasks', { repositoryId: repository.id, request: '需求', model: 'deepseek/deepseek-v4-flash', ...body })).body;
      const base = `/api/tasks/${id}`;
      const get = async () => (await alice.get(base)).body;
      return {
        id: id as string,
        repo,
        alice,
        get,
        events: async () => (await alice.get(`${base}/events`)).body as any[],
        commands: async () => (await alice.get(`${base}/commands`)).body as any[],
        text: async (name: string) => (await alice.get(`${base}/${name}`)).body as string,
        /** 看过报告后同意推送。 */
        publish: async () => alice.post(`${base}/publish`, { head: ((await alice.get(`${base}/report.json`)).body as { head: string }).head }),
        cancel: () => alice.post(`${base}/cancel`),
        /** 答复当前唯一的待处理事项。 */
        answer: async (value: object) => {
          const { prompts } = await get();
          return alice.post(`${base}/prompts/${prompts[0].id}/answer`, value);
        },
        /** 一路同意，直到任务结束。 */
        finish: async (run: () => Promise<void>) => {
          for (await run(); (await get()).status === 'waiting'; await run()) {
            const [prompt] = (await get()).prompts;
            await alice.post(`${base}/prompts/${prompt.id}/answer`, prompt.kind === 'gate' ? { action: 'approve' } : { decision: 'once' });
          }
        },
        sandboxes: () => docker.list({ 'crew.task': id }),
      };
    },
    /** 在真实端口上提供接口和网页，供浏览器和命令行使用。 */
    async listen(webDir?: string, registration?: Registration) {
      const http = createHttpServer();
      await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
      const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      http.on('request', getRequestListener(createServer(db, fake, { publicUrl: url, webDir, registration }).app.fetch));
      return {
        url,
        /** 断开所有连接，模拟网络中断。 */
        disconnect: () => http.closeAllConnections(),
        close: () => new Promise<void>(done => {
          http.close(() => done());
          http.closeAllConnections();
        }),
      };
    },
    /** 建立一个工作进程，模型按脚本回答。 */
    worker(script: Script = {}, options: Partial<WorkerOptions> = {}) {
      const calls: { role: Role; seen: string }[] = [];
      const queues = structuredClone({ productManager: requirements, ...script });
      const worker = new Worker({
        db, progress, github: server.github, modelKeys: new Map([['deepseek', PLATFORM_KEY]]), defaultQuota: DEFAULT_QUOTA, secrets: [PLATFORM_KEY], provider: docker, dataDir, concurrency: 1, leaseMs: 6000, log: message => logs.push(message),
        resolveModel: () => role =>
          new MastraLanguageModelV2Mock({
            doStream: async options => {
              calls.push({ role, seen: JSON.stringify(options.prompt) });
              const next = queues[role]?.shift();
              return next ? toolCallStream(next) : createDemoModel(role, 0).doStream(options);
            },
          }),
        ...options,
      });
      /** 处理完当前能做的全部工作。 */
      const run = async () => {
        await worker.fill();
        await worker.idle();
      };
      return { worker, calls, run };
    },
    async close() {
      await destroyAll(docker, {});
      await docker.shutdown();
      await fake.close();
      await database.drop();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;
