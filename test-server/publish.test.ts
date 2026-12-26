import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { git, runCommand, submitTask, writeFile, type Script } from '../test/helpers.js';
import { claim, startStack, type Stack } from './worker-kit.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(() => stack?.close());
afterEach(async () => {
  await stack.db.asSystem(query => query('delete from tasks'));
  stack.fake.pulls.length = 0;
  await stack.worker().worker.sweep();
});

const good: Script = { engineer: [writeFile('a.txt', 'good\n'), submitTask('修好了 @someone，关闭 #12')], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-001'])] };
const branches = (repo: string) => git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').trim().split('\n');

async function completed(script: Script = good, files?: (repo: string) => void, request = '修复 @team 说的 #7') {
  const t = await stack.newTask(files, { request });
  const { run, worker } = stack.worker(script);
  await t.finish(run);
  expect(await t.get()).toMatchObject({ status: 'completed' });
  return { ...t, worker };
}

it('任务完成后不会自动推送；同意后推送任务分支并创建合并请求，主分支不变', async () => {
  const t = await completed();
  const main = git(t.repo, 'rev-parse', 'main');
  expect(await t.worker.publishNext()).toBe(false);
  expect(branches(t.repo)).toEqual(['main']);

  expect((await t.publish()).status).toBe(200);
  // 重复点击只有一次有效
  expect((await t.publish()).status).toBe(409);
  expect(await t.worker.publishNext()).toBe(true);
  const { publication } = await t.get();
  expect(publication).toMatchObject({ status: 'published', number: 1, url: expect.stringContaining('/alice/app/pull/1') });
  expect(branches(t.repo)).toEqual([`crewdev/${t.id}`, 'main']);
  expect(git(t.repo, 'rev-parse', 'main')).toBe(main);
  expect(git(t.repo, 'show', `crewdev/${t.id}:a.txt`)).toBe('good\n');
  const [pull] = stack.fake.pulls;
  expect(pull).toMatchObject({ head: `crewdev/${t.id}`, base: 'main' });
  expect(pull!.body).toContain('建议合并');
  // 模型和用户写的文字不会通知别人，也不会关闭问题
  const messages = git(t.repo, 'log', '--format=%B', `main..crewdev/${t.id}`);
  expect(messages).toContain('修好了');
  expect(pull!.title + pull!.body + messages).not.toMatch(/@(someone|team)|#(12|7)/);
  expect(stack.fake.grants().at(-1)).toEqual({ ids: [1], permissions: { contents: 'write', metadata: 'read', pull_requests: 'write' } });
  expect((await t.publish()).status).toBe(409);
});

it('创建合并请求后连接断开：重试时沿用已有的，不会重复创建', async () => {
  const t = await completed();
  stack.fake.faults.dropNextPull = true;
  await t.publish();
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('连接 GitHub 失败') });
  expect((await t.publish()).status).toBe(200);
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'published', number: 1, error: null });
  expect(stack.fake.pulls).toHaveLength(1);
});

it('推送途中后台退出：租约到期后继续，结果只有一份', async () => {
  const t = await completed();
  await t.publish();
  // 模拟已经推送完，但还没记录就退出
  await t.worker.publishNext();
  await stack.db.asSystem(query => query(`update publications set status = 'pending', number = null, url = null, lease_until = now() + interval '1 minute'`));
  expect(await t.worker.publishNext()).toBe(false);
  await stack.db.asSystem(query => query(`update publications set lease_until = now() - interval '1 second'`));
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'published', number: 1 });
  expect(stack.fake.pulls).toHaveLength(1);
});

it('GitHub 上已有内容不同的同名分支：不覆盖', async () => {
  const t = await completed();
  git(t.repo, 'branch', `crewdev/${t.id}`, 'main');
  const before = git(t.repo, 'rev-parse', `crewdev/${t.id}`);
  await t.publish();
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('没有覆盖') });
  expect(git(t.repo, 'rev-parse', `crewdev/${t.id}`)).toBe(before);
});

it('仓库没有主分支：不推送任何分支', async () => {
  const t = await completed();
  git(t.repo, 'checkout', '-q', '--detach');
  git(t.repo, 'branch', '-D', 'main');
  await t.publish();
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('还没有主分支') });
  expect(git(t.repo, 'for-each-ref', 'refs/heads')).toBe('');
});

/** 把仓库变成刚在 GitHub 上新建、没有任何提交的样子。 */
function makeEmpty(repo: string) {
  git(repo, 'checkout', '-q', '--orphan', 'unused');
  git(repo, 'branch', '-D', 'main');
}

it('空仓库：可以直接开始；同意推送后才建立主分支，同一个仓库的多个任务都能创建合并请求', async () => {
  const t = await stack.newTask();
  makeEmpty(t.repo);
  const first = stack.worker(good);
  await t.finish(first.run);
  expect(await t.get()).toMatchObject({ status: 'completed' });
  // 没有同意之前，GitHub 上的仓库保持原样
  expect(git(t.repo, 'for-each-ref')).toBe('');

  // 第一个任务推送之前，又在同一个空仓库里完成了另一个任务
  const [repository] = (await t.alice.get('/api/repositories')).body;
  const { id } = (await t.alice.post('/api/tasks', { repositoryId: repository.id, request: '另一个', model: 'deepseek/deepseek-v4-flash' })).body;
  const second = stack.worker(good);
  const other = { get: async () => (await t.alice.get(`/api/tasks/${id}`)).body };
  for (await second.run(); (await other.get()).status === 'waiting'; await second.run()) {
    const [prompt] = (await other.get()).prompts;
    await t.alice.post(`/api/tasks/${id}/prompts/${prompt.id}/answer`, prompt.kind === 'gate' ? { action: 'approve' } : { decision: 'once' });
  }

  await t.publish();
  await first.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'published', number: 1, error: null });
  expect(branches(t.repo)).toEqual([`crewdev/${t.id}`, 'main']);
  // 主分支只有一个空提交，全部改动都在合并请求里
  expect(git(t.repo, 'ls-tree', '-r', 'main')).toBe('');
  expect(git(t.repo, 'diff', '--name-only', `main...crewdev/${t.id}`)).toBe('a.txt\n');

  // 第一个合并之后，第二个仍然可以推送
  git(t.repo, 'update-ref', 'refs/heads/main', `crewdev/${t.id}`);
  const merged = git(t.repo, 'rev-parse', 'main');
  await t.alice.post(`/api/tasks/${id}/publish`, { head: (await t.alice.get(`/api/tasks/${id}/report.json`)).body.head });
  await first.worker.publishNext();
  expect((await other.get()).publication).toMatchObject({ status: 'published', number: 2, error: null });
  expect(git(t.repo, 'rev-parse', 'main')).toBe(merged);
});

it('空仓库在任务期间有了别的内容：不推送，并说明原因', async () => {
  const t = await stack.newTask();
  const main = git(t.repo, 'rev-parse', 'main').trim();
  makeEmpty(t.repo);
  const { run, worker } = stack.worker(good);
  await t.finish(run);
  git(t.repo, 'branch', 'main', main);
  await t.publish();
  await worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('任务开始时') });
  expect(branches(t.repo)).toEqual(['main']);
  expect(git(t.repo, 'rev-parse', 'main').trim()).toBe(main);
});

it('GitHub 拒绝创建合并请求：显示它给出的原因', async () => {
  const t = await completed();
  stack.fake.faults.rejectPulls = true;
  await t.publish();
  await t.worker.publishNext();
  stack.fake.faults.rejectPulls = false;
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('No commits between') });
});

it('用户只剩只读权限：拒绝推送', async () => {
  const t = await completed();
  stack.fake.repositories[0]!.access['alice'] = 'read';
  await t.publish();
  await t.worker.publishNext();
  expect((await t.get()).publication).toMatchObject({ status: 'failed', error: expect.stringContaining('没有权限写入') });
  expect(branches(t.repo)).toEqual(['main']);
});

it('改动了 GitHub Actions：报告醒目提示，并且不能推送，只能下载补丁', async () => {
  const t = await completed(
    { engineer: [writeFile('.github/workflows/ci.yml', 'on: push\n'), submitTask()], tester: [claim('unverified')] },
    repo => {
      mkdirSync(join(repo, '.github/workflows'), { recursive: true });
      writeFileSync(join(repo, '.github/workflows/ci.yml'), 'on: pull_request\n');
    },
  );
  expect(await t.text('report')).toMatch(/⚠ 改动了自动化或部署配置.*\.github\/workflows\/ci\.yml/);
  expect((await t.publish()).body.error.code).toBe('WORKFLOW_FILES');
  expect(await t.text('patch')).toContain('+on: push');
  expect(await t.worker.publishNext()).toBe(false);
});

it('没有完成、没有改动、报告已变化时都不能推送', async () => {
  const t = await completed({ engineer: [{ tool: 'submit_task', input: { summary: 'x', noChangesNeeded: true } }], tester: [claim('unverified')] });
  expect((await t.publish()).body.error.code).toBe('NO_CHANGES');
  expect((await t.alice.post(`/api/tasks/${t.id}/publish`, { head: 'x' })).body.error.code).toBe('STALE_REPORT');
  await stack.db.asSystem(query => query(`update tasks set status = 'failed'`));
  expect((await t.publish()).body.error.code).toBe('NOT_COMPLETED');
});
