import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createScriptedModel } from '../src/demo/scripted-model.js';
import { startStack, type Stack } from './worker-kit.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(() => stack?.close());

it('演示的剧情：测试员发现故意留下的错误，返工一次后建议合并', async () => {
  const t = await stack.newTask(repo => cpSync(join(import.meta.dirname, '../examples/1-slugify/repo'), repo, { recursive: true }), { mode: 'full' });
  const { worker } = stack.worker({}, { resolveModel: () => role => createScriptedModel(role) });
  const run = async () => {
    await worker.fill();
    await worker.idle();
  };
  await run();
  await t.answer({ action: 'answer', answers: ['直接截断'] });
  await t.finish(run);
  expect(await t.get()).toMatchObject({ status: 'completed' });
  const reviews = (await t.events()).filter(e => e.type === 'review_finished');
  expect(reviews).toMatchObject([{ passed: 2, failed: 1 }, { passed: 3, failed: 0 }]);
  expect(await t.text('report')).toContain('**建议合并**');
});

it('正式后台不能选用模拟模型', async () => {
  const t = await stack.newTask();
  const [repository] = (await t.alice.get('/api/repositories')).body;
  expect((await t.alice.post('/api/tasks', { repositoryId: repository.id, request: 'x', model: 'demo/scripted' })).body.error.code).toBe('MODEL_KEY_MISSING');
  expect((await t.alice.get('/api/me')).body.demo).toBe(false);
});
