import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Engine, type UserResponse } from '../src/engine/index.js';
import { git, goodRequirements, makeRepo, openEngine, promptOf, submitTask, writeFile } from './helpers.js';

/** 用户工作区和主分支的状态。 */
const snapshot = (repo: string) => git(repo, 'status', '--porcelain', '--branch') + git(repo, 'for-each-ref', 'refs/heads/main') + git(repo, 'stash', 'list');

const approve: UserResponse = { action: 'approve' };

describe('完整流程', () => {
  it('四个角色依次工作，经过提问和两个确认点后走完', async () => {
    const at = makeRepo();
    const { engine, calls, events } = await openEngine(at);
    engine.init();
    const before = snapshot(at.repo);

    let outcome = await engine.start('加一个功能', 'full');
    const id = outcome.taskId;
    expect(promptOf(outcome).kind).toBe('questions');
    outcome = await engine.respond(id, promptOf(outcome).promptId, { action: 'answer', answers: ['兼容旧接口'] });
    expect(promptOf(outcome).kind).toBe('confirm-requirements');
    expect(JSON.stringify(promptOf(outcome))).toContain('兼容旧接口');
    outcome = await engine.respond(id, promptOf(outcome).promptId, approve);
    expect(promptOf(outcome).kind).toBe('confirm-design');
    outcome = await engine.respond(id, promptOf(outcome).promptId, approve);
    expect(outcome.status).toBe('completed');

    expect(calls.map(c => c.role)).toEqual(['productManager', 'productManager', 'architect', 'engineer', 'engineer', 'engineer', 'tester']);
    const { dir, status, tokens } = engine.listTasks()[0]!;
    expect(status).toBe('completed');
    expect(tokens).toBe(7 * 120);
    for (const name of ['requirements', 'design', 'implementation', 'verification']) {
      expect(() => JSON.parse(readFileSync(join(dir, 'documents', `${name}.json`), 'utf8'))).not.toThrow();
    }
    expect(events.at(-1)).toMatchObject({ type: 'task_finished', status: 'completed' });
    expect(snapshot(at.repo)).toBe(before);
  });

  it('测试员看不到工程师的自我评价', async () => {
    const { engine, calls } = await openEngine(makeRepo(), {
      productManager: [{ tool: 'submit_requirements', input: goodRequirements }],
      engineer: [writeFile('a.txt', 'a'), submitTask('自夸内容-全部通过')],
    });
    engine.init();
    let outcome = await engine.start('需求', 'full');
    outcome = await engine.respond(outcome.taskId, promptOf(outcome).promptId, approve);
    outcome = await engine.respond(outcome.taskId, promptOf(outcome).promptId, approve);
    expect(outcome.status).toBe('completed');
    expect(calls.find(c => c.role === 'tester')!.seen).not.toContain('自夸内容');
  });
});

describe('人工确认点', () => {
  const direct = { productManager: [{ tool: 'submit_requirements', input: goodRequirements }] };

  it('提意见后由原角色重做，并且再次确认', async () => {
    const { engine, calls } = await openEngine(makeRepo(), direct);
    engine.init();
    const first = await engine.start('需求', 'full');
    const second = await engine.respond(first.taskId, promptOf(first).promptId, { action: 'revise', feedback: '要支持中文' });
    expect(promptOf(second).kind).toBe('confirm-requirements');
    expect(promptOf(second).promptId).not.toBe(promptOf(first).promptId);
    expect(calls[1]!.seen).toContain('要支持中文');
    // 旧问题的回答不能再生效
    await expect(engine.respond(first.taskId, promptOf(first).promptId, approve)).rejects.toMatchObject({ code: 'STALE_PROMPT' });
  });

  it('用户直接修改的文档会交给下一个角色', async () => {
    const { engine, calls } = await openEngine(makeRepo(), direct);
    engine.init();
    const first = await engine.start('需求', 'full');
    const document = { ...goodRequirements, acceptanceCriteria: [{ id: 'AC-7', description: '用户改过的标准' }] };
    const second = await engine.respond(first.taskId, promptOf(first).promptId, { action: 'approve', document });
    expect(promptOf(second).kind).toBe('confirm-design');
    expect(calls.find(c => c.role === 'architect')!.seen).toContain('用户改过的标准');
  });

  it('改坏的文档被拒绝，之后仍可重新回答', async () => {
    const { engine } = await openEngine(makeRepo(), direct);
    engine.init();
    const first = await engine.start('需求', 'full');
    const { promptId } = promptOf(first);
    await expect(engine.respond(first.taskId, promptId, { action: 'approve', document: { goal: '' } })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(promptOf(await engine.respond(first.taskId, promptId, approve)).kind).toBe('confirm-design');
  });

  it.each(['requirements', 'design'])('在 %s 确认点放弃后，后面的角色不再工作', async phase => {
    const at = makeRepo();
    const { engine, calls } = await openEngine(at, direct);
    engine.init();
    let outcome = await engine.start('需求', 'full');
    if (phase === 'design') outcome = await engine.respond(outcome.taskId, promptOf(outcome).promptId, approve);
    outcome = await engine.respond(outcome.taskId, promptOf(outcome).promptId, { action: 'reject' });
    expect(outcome.status).toBe('rejected');
    expect(calls.some(c => c.role === 'engineer')).toBe(false);
    // 没有用到的分支和目录会清掉
    expect(git(at.repo, 'for-each-ref', 'refs/heads/crewdev')).toBe('');
    expect(git(at.repo, 'worktree', 'list').trim().split('\n')).toHaveLength(1);
    await expect(engine.resume(outcome.taskId)).rejects.toMatchObject({ code: 'TASK_NOT_RESUMABLE' });
  });
});

describe('交接文档校验', () => {
  const bad = { tool: 'submit_requirements', input: { ...goodRequirements, acceptanceCriteria: [] } };
  const good = { tool: 'submit_requirements', input: goodRequirements };

  it('前两次不合格，第三次合格，可以继续', async () => {
    const { engine, events } = await openEngine(makeRepo(), { productManager: [bad, bad, good] });
    engine.init();
    expect(promptOf(await engine.start('需求', 'full')).kind).toBe('confirm-requirements');
    expect(events.filter(e => e.type === 'role_retry')).toHaveLength(2);
  });

  it('连续三次不合格就停止并报告失败，不会有第四次调用', async () => {
    const { engine, calls } = await openEngine(makeRepo(), { productManager: [bad, bad, bad, good] });
    engine.init();
    const outcome = await engine.start('需求', 'full');
    expect(outcome).toMatchObject({ status: 'failed', error: expect.stringContaining('productManager') });
    expect(calls).toHaveLength(3);
    expect(engine.listTasks()[0]!.status).toBe('failed');
  });

  it('方案漏掉验收标准会被退回，错误说明会交给模型', async () => {
    const design = { approach: 'a', files: [], risks: [], tasks: [{ id: 'T-1', title: 't', description: 'd', criteria: ['AC-9'] }] };
    const { engine, calls, events } = await openEngine(makeRepo(), {
      productManager: [good],
      architect: [{ tool: 'submit_design', input: design }],
    });
    engine.init();
    const first = await engine.start('需求', 'full');
    const second = await engine.respond(first.taskId, promptOf(first).promptId, approve);
    expect(promptOf(second).kind).toBe('confirm-design');
    expect(events.filter(e => e.type === 'role_retry')).toHaveLength(1);
    expect(calls.filter(c => c.role === 'architect')[1]!.seen).toContain('没有任务覆盖验收标准：AC-1');
  });

  it('超过 3 个问题会被退回', async () => {
    const { engine, events } = await openEngine(makeRepo(), {
      productManager: [{ tool: 'ask_user', input: { questions: ['1', '2', '3', '4'] } }, good],
    });
    engine.init();
    expect(promptOf(await engine.start('需求', 'full')).kind).toBe('confirm-requirements');
    expect(events.filter(e => e.type === 'role_retry')).toHaveLength(1);
  });
});

describe('启动前检查', () => {
  it('没有配置、需求为空、模型不认识、缺少密钥都会在创建任务前报错', async () => {
    const at = makeRepo();
    const engine = await Engine.open({ cwd: at.repo, homeDir: at.homeDir });
    await expect(engine.start('需求', 'full')).rejects.toMatchObject({ code: 'CONFIG_MISSING' });
    const path = engine.init();
    expect(() => engine.init()).toThrow(expect.objectContaining({ code: 'CONFIG_EXISTS' }));
    await expect(engine.start('  ', 'full')).rejects.toMatchObject({ code: 'EMPTY_REQUEST' });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path, readFileSync(path, 'utf8').replace('demo/scripted', 'nobody/some-model'));
    await expect(engine.start('需求', 'full')).rejects.toMatchObject({ code: 'MODEL_UNSUPPORTED' });
    vi.stubEnv('DEEPSEEK_API_KEY', '');
    writeFileSync(path, readFileSync(path, 'utf8').replace('nobody/some-model', 'deepseek/deepseek-v4-flash'));
    await expect(engine.start('需求', 'full')).rejects.toMatchObject({ code: 'API_KEY_MISSING', detail: expect.stringContaining('DEEPSEEK_API_KEY') });
    vi.unstubAllEnvs();
    expect(engine.listTasks()).toEqual([]);
  });

  it('不在 Git 仓库里会报错；任务 ID 不能当路径用', async () => {
    const at = makeRepo();
    await expect(Engine.open({ cwd: '/', homeDir: at.homeDir })).rejects.toMatchObject({ code: 'NOT_A_GIT_REPO' });
    const { engine } = await openEngine(at);
    engine.init();
    await expect(engine.resume('../../etc')).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  });
});
