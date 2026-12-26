// 用真实模型走一遍云端流程：真实的数据库、沙箱和工作进程，模拟的 GitHub。会产生费用：
//   CREW_SPEND_MONEY=1 corepack pnpm exec vitest run --config vitest.live.config.ts
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { git } from '../test/helpers.js';
import { platformModels } from '../src/server/models.js';
import { startStack, type Stack } from '../test-server/worker-kit.js';

const MODEL = 'deepseek/deepseek-v4-flash';
/** 每个任务的费用上限（美元）。达到后停下，不会自动提高。 */
const MAX_COST = Number(process.env['CREW_LIVE_MAX_USD'] ?? 0.1);
const key = process.env['DEEPSEEK_API_KEY'];
let stack: Stack;

beforeAll(async () => {
  if (process.env['CREW_SPEND_MONEY'] !== '1') throw new Error('会产生费用，确认后请设置 CREW_SPEND_MONEY=1');
  if (!key) throw new Error('缺少 DEEPSEEK_API_KEY');
  // 移走环境变量里的密钥，证明用的是平台配置的那一个。
  delete process.env['DEEPSEEK_API_KEY'];
  stack = await startStack();
});
afterAll(() => stack?.close());

const files = (repo: string) => {
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'slug', type: 'module', scripts: { test: 'node --test' } }, null, 2));
  writeFileSync(join(repo, 'slugify.js'), `export function slugify(text) {\n  return text\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-+|-+$/g, '');\n}\n`);
  writeFileSync(join(repo, 'slugify.test.js'), `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { slugify } from './slugify.js';\n\ntest('转换为小写并用连字符连接', () => {\n  assert.equal(slugify('Hello, World!'), 'hello-world');\n});\n`);
};
const request = '给 slugify 增加可选参数 maxLength：结果超过这个长度时截断，并且不能以连字符结尾。不传时行为不变。';

async function start() {
  const t = await stack.newTask(files, { request, model: MODEL, budget: { maxCost: MAX_COST, maxTokens: 1_000_000 } });
  const worker = () => stack.worker({}, { resolveModel: platformModels, modelKeys: new Map([['deepseek', key!]]), secrets: [key!] }).worker;
  /** 替用户处理确认事项。预算用完时不提高，直接失败。 */
  const respond = async () => {
    const [prompt] = (await t.get()).prompts;
    console.log('待处理', prompt.kind, JSON.stringify(prompt.payload).slice(0, 300));
    if (prompt.kind === 'gate') await t.answer(prompt.payload.kind === 'questions' ? { action: 'answer', answers: prompt.payload.questions.map(() => '按你认为合理的方式处理') } : { action: 'approve' });
    else if (prompt.kind === 'approval') await t.answer({ decision: 'once' });
    else throw new Error(`停下来了：${JSON.stringify(prompt.payload)}`);
  };
  const drive = async () => {
    for (;;) {
      const current = worker();
      await current.fill();
      await current.idle();
      if ((await t.get()).status !== 'waiting') return;
      await respond();
    }
  };
  const summary = async () => {
    const usage = (await t.events()).findLast(e => e.type === 'usage');
    console.log(`状态 ${(await t.get()).status}，${usage.totalTokens} token，约 ${usage.totalCost.toFixed(4)} 美元`);
  };
  return { t, worker, respond, drive, summary };
}

async function check(t: Awaited<ReturnType<typeof start>>['t']) {
  expect(await t.get()).toMatchObject({ status: 'completed' });
  console.log((await t.text('report')).split('## 3.')[0]);
  expect((await t.publish()).status).toBe(200);
  await stack.worker().worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'published' });
  const code = git(t.repo, 'show', `crewdev/${t.id}:slugify.js`);
  const { slugify } = (await import(`data:text/javascript,${encodeURIComponent(code)}`)) as { slugify: (text: string, option?: unknown) => string };
  expect(slugify('Hello, World!')).toBe('hello-world');
  const cut = [slugify('hello world', 6), slugify('hello world', { maxLength: 6 })];
  expect(cut).toContain('hello');
  const dump = await stack.db.asSystem(query => query<{ all: string }>(`select string_agg(value, '') as all from (select value from task_state union all select value from task_log) x`));
  expect(dump[0]!.all).not.toContain(key);
}

it('真实模型在云端沙箱里完成任务并推送', async () => {
  const { t, drive, summary } = await start();
  await drive().finally(summary);
  await check(t);
});

it('工程师工作到一半时后台重启：真实模型接着原来的对话完成', async () => {
  const { t, worker, respond, drive, summary } = await start();
  const first = worker();
  await first.fill();
  await first.idle();
  await respond();
  // 工程师改过文件之后停机。在那之前它可能先请求执行命令，要照常答复。
  const changed = async () => (await t.events()).some(e => e.type === 'file_changed');
  const second = worker();
  for (const deadline = Date.now() + 180_000; !(await changed()); await new Promise(done => setTimeout(done, 200))) {
    const { status } = await t.get();
    if (Date.now() > deadline || status === 'completed' || status === 'failed') throw new Error(`没有等到改文件，状态 ${status}`);
    if (status === 'waiting') await respond();
    if (status === 'queued' || status === 'waiting') await second.fill();
  }
  await second.stop();
  const before = await t.events();
  console.log('已停止后台，状态', (await t.get()).status, before.map(e => e.type).join(' '));
  expect(await t.get()).toMatchObject({ status: 'queued' });
  await drive().finally(summary);
  await check(t);
  const events = await t.events();
  console.log('重启之后', events.slice(before.length).map(e => e.type).join(' '));
  // 没有丢弃半成品重做，也没有重复提交
  expect(events.some(e => e.type === 'changes_set_aside' && e.reason === 'interrupted')).toBe(false);
  expect(events.filter(e => e.type === 'step_committed')).toHaveLength(1);
});
