import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import { goodRequirements, makeRepo, openEngine, promptOf } from './helpers.js';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'out', 'test-dist');

beforeAll(() => {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
}, 60_000);

/** 在另一个进程里推进任务；指定的角色会一直卡住，等着被强杀。 */
function spawnStuck(at: { repo: string; homeDir: string }, stuckRole: string, action: string) {
  const url = (file: string) => JSON.stringify(pathToFileURL(join(dist, file)).href);
  const code = `
    const { Engine } = await import(${url('engine/index.js')});
    const { createDemoModel } = await import(${url('engine/models/demo-model.js')});
    const engine = await Engine.open({ cwd: ${JSON.stringify(at.repo)}, homeDir: ${JSON.stringify(at.homeDir)},
      resolveModel: role => createDemoModel(role, role === ${JSON.stringify(stuckRole)} ? 1e9 : 0) });
    engine.subscribe(e => { if (e.type === 'role_started' && e.role === ${JSON.stringify(stuckRole)}) setTimeout(() => console.log('STUCK'), 200); });
    ${action}`;
  return spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
}

async function killWhenStuck(child: ReturnType<typeof spawnStuck>) {
  await once(child.stdout!, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
}

it('停在确认点后，换一个引擎实例能拿到同一个问题并继续', async () => {
  const at = makeRepo();
  const first = await openEngine(at, { productManager: [{ tool: 'submit_requirements', input: goodRequirements }] });
  first.engine.init();
  const waiting = await first.engine.start('需求', 'full');

  const second = await openEngine(at);
  expect(second.engine.listTasks()[0]!.status).toBe('waiting');
  const resumed = await second.engine.resume(waiting.taskId);
  expect(promptOf(resumed)).toEqual(promptOf(waiting));
  expect(second.calls).toEqual([]); // 恢复时不重新花钱生成
  const next = await second.engine.respond(waiting.taskId, promptOf(resumed).promptId, { action: 'approve' });
  expect(promptOf(next).kind).toBe('confirm-design');
  // 恢复后的累计用量要包含中断之前的部分
  expect(second.events.findLast(e => e.type === 'usage')).toMatchObject({ totalTokens: 240 });
});

it('第一个角色工作时进程被强杀，可以继续', async () => {
  const at = makeRepo();
  const { engine } = await openEngine(at);
  engine.init();
  await killWhenStuck(spawnStuck(at, 'productManager', `await engine.start('需求', 'full');`));
  const [task] = engine.listTasks();
  expect(task!.status).toBe('interrupted');
  expect(promptOf(await engine.resume(task!.id)).kind).toBe('questions');
});

it('用户同意需求后、架构师工作时进程被强杀，回答不丢失，产品经理不重做', async () => {
  const at = makeRepo();
  const { engine, calls } = await openEngine(at, { productManager: [{ tool: 'submit_requirements', input: goodRequirements }] });
  engine.init();
  const { taskId, ...waiting } = await engine.start('需求', 'full');
  const { promptId } = promptOf({ taskId, ...waiting } as never);
  await killWhenStuck(spawnStuck(at, 'architect', `await engine.respond('${taskId}', '${promptId}', { action: 'approve' });`));
  expect(engine.listTasks()[0]!.status).toBe('interrupted');
  expect(promptOf(await engine.resume(taskId)).kind).toBe('confirm-design');
  expect(calls.map(c => c.role)).toEqual(['productManager', 'architect']);
});

it('用户提意见后、重做过程中进程被强杀，意见不丢失也不重复', async () => {
  const at = makeRepo();
  const { engine, calls } = await openEngine(at, { productManager: [{ tool: 'submit_requirements', input: goodRequirements }] });
  engine.init();
  const waiting = await engine.start('需求', 'full');
  const { promptId } = promptOf(waiting);
  await killWhenStuck(spawnStuck(at, 'productManager', `await engine.respond('${waiting.taskId}', '${promptId}', { action: 'revise', feedback: '独特意见' });`));
  expect(promptOf(await engine.resume(waiting.taskId)).kind).toBe('confirm-requirements');
  expect(calls[1]!.seen.split('独特意见')).toHaveLength(2);
});

it('同一个任务不能被两个进程同时推进；持有者退出后锁自动失效', async () => {
  const at = makeRepo();
  const { engine } = await openEngine(at);
  engine.init();
  const child = spawnStuck(at, 'productManager', `await engine.start('需求', 'full');`);
  await once(child.stdout!, 'data');
  const { id, status, dir } = engine.listTasks()[0]!;
  expect(status).toBe('running');
  await expect(engine.resume(id)).rejects.toMatchObject({ code: 'TASK_LOCKED' });
  child.kill('SIGKILL');
  await once(child, 'exit');
  writeFileSync(join(dir, 'events.jsonl'), '{"写了一半', { flag: 'a' });
  expect((await engine.resume(id)).status).toBe('waiting');
});
