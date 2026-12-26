// 作为独立进程运行的工作进程，供强制结束和冻结的测试使用。模型按参数里的脚本回答。
const { dist, databaseUrl, masterKey, github, dataDir, sandbox, script, leaseMs } = JSON.parse(process.argv[2]);
const load = path => import(`${dist}/${path}`);
const [{ Database }, { GitHub }, { KeyVault }, { Worker }, { DockerProvider }, { createDemoModel, toolCallStream }] = await Promise.all(
  ['server/database.js', 'server/github.js', 'server/key-vault.js', 'server/worker.js', 'sandbox/docker.js', 'engine/models/demo-model.js'].map(load),
);
const { PostgresStore } = await import('@mastra/pg');
const { MastraLanguageModelV2Mock } = await import('@mastra/core/test-utils/llm-mock');

const db = new Database(databaseUrl);
const progress = new PostgresStore({ id: 'child', pool: db.pool, schemaName: 'mastra' });
new Worker({
  db, progress, github: new GitHub(github), vault: new KeyVault(Buffer.from(masterKey, 'base64')), provider: new DockerProvider(sandbox), dataDir, concurrency: 1, leaseMs, pollMs: 200,
  log: message => console.log(message),
  resolveModel: () => role =>
    new MastraLanguageModelV2Mock({
      doStream: async options => {
        const next = script[role]?.shift();
        return next ? toolCallStream(next) : createDemoModel(role, 0).doStream(options);
      },
    }),
}).start();
