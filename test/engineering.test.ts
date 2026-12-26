import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRecord } from '../src/engine/store/task-store.js';
import { git, goodRequirements, makeRepo, openEngine, promptOf, runCommand, runToEnd, submitTask, writeFile, type Script } from './helpers.js';

const requirements = [{ tool: 'submit_requirements', input: goodRequirements }];
const plan = (...ids: string[]) => [
  {
    tool: 'submit_design',
    input: {
      approach: 'a',
      files: [],
      risks: [],
      tasks: ids.map(id => ({ id, title: `标题 ${id}`, description: 'd', criteria: ['AC-1'] })),
    },
  },
];

async function setup(engineer: NonNullable<Script['engineer']>, extra: Script = {}, tasks = ['T-1']) {
  const at = makeRepo();
  const opened = await openEngine(at, { productManager: requirements, architect: plan(...tasks), engineer, ...extra });
  opened.engine.init();
  const commands = () => {
    const file = join(opened.engine.listTasks()[0]!.dir, 'commands.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as CommandRecord) : [];
  };
  return { at, ...opened, commands };
}
const branchOf = (o: Awaited<ReturnType<typeof runToEnd>>) => {
  if (o.status !== 'completed') throw new Error(JSON.stringify(o));
  return o.branch;
};

describe('工程师', () => {
  it('逐个任务提交到独立分支，用户的工作区、主分支和未提交改动都不变', async () => {
    const { at, engine, events } = await setup(
      [writeFile('one.txt', '1'), submitTask('第一'), writeFile('two.txt', '2'), submitTask('第二')],
      {},
      ['T-1', 'T-2'],
    );
    writeFileSync(join(at.repo, 'hello.txt'), '用户正在改\n');
    const main = git(at.repo, 'rev-parse', 'main');
    const status = git(at.repo, 'status', '--porcelain');

    const outcome = await runToEnd(engine);
    const branch = branchOf(outcome);
    expect(outcome).toMatchObject({ commits: 2 });
    expect(git(at.repo, 'log', '--format=%s', '--reverse', `main..${branch}`)).toBe('标题 T-1\n标题 T-2\n');
    expect(git(at.repo, 'show', `${branch}:two.txt`)).toBe('2');
    expect(git(at.repo, 'show', `${branch}:hello.txt`)).toBe('hello\n');
    expect(git(at.repo, 'rev-parse', 'main')).toBe(main);
    expect(git(at.repo, 'status', '--porcelain')).toBe(status);
    expect(events.find(e => e.type === 'worktree_ready')).toMatchObject({ uncommittedFiles: 1 });
  });

  it('空仓库也能工作，主分支保持没有提交的状态', async () => {
    const { at, engine } = await setup([writeFile('a.txt', 'a'), submitTask()]);
    rmSync(join(at.repo, '.git'), { recursive: true });
    git(at.repo, 'init', '-q', '-b', 'main');
    const branch = branchOf(await runToEnd(engine));
    expect(git(at.repo, 'ls-tree', '--name-only', branch)).toBe('a.txt\n');
    expect(git(at.repo, 'for-each-ref', 'refs/heads/main')).toBe('');
  });

  it('什么都没改就提交会被退回；明确说明不需要改动则接受', async () => {
    const { engine, events } = await setup([submitTask('做完了'), { tool: 'submit_task', input: { summary: '已经有了', noChangesNeeded: true } }]);
    expect(await runToEnd(engine)).toMatchObject({ status: 'completed', commits: 0 });
    expect(events.filter(e => e.type === 'role_retry')).toMatchObject([{ reason: expect.stringContaining('没有任何文件改动') }]);
  });

  it('不提交依赖目录和下载缓存，也不运行仓库里的 git 钩子', async () => {
    const { at, engine } = await setup([writeFile('node_modules/x/index.js', '1'), writeFile('.pnpm-store/v10/files/00/a', '1'), writeFile('a.txt', 'a'), submitTask()]);
    const marker = join(at.repo, '..', 'hook-ran');
    for (const hook of ['pre-commit', 'post-checkout', 'commit-msg']) {
      const file = join(at.repo, '.git/hooks', hook);
      mkdirSync(join(at.repo, '.git/hooks'), { recursive: true });
      writeFileSync(file, `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(file, 0o755);
    }
    const branch = branchOf(await runToEnd(engine));
    expect(git(at.repo, 'ls-tree', '-r', '--name-only', branch)).toBe('a.txt\nhello.txt\n');
    expect(existsSync(marker)).toBe(false);
  });
});

it('一次新增大量文件时提醒工程师；清掉后只提交需要的', async () => {
  const many = runCommand('mkdir -p cache && seq 1 150 | split -l 1 - cache/f');
  const { at, engine, events, approver } = await setup([many, writeFile('a.txt', 'a'), submitTask(), runCommand('rm -r cache'), submitTask()]);
  approver.answer = () => ({ decision: 'once' });
  const branch = branchOf(await runToEnd(engine));
  expect(events.filter(e => e.type === 'role_retry')).toMatchObject([{ reason: expect.stringContaining('151 个新文件，位于 a.txt、cache') }]);
  expect(git(at.repo, 'ls-tree', '-r', '--name-only', branch)).toBe('a.txt\nhello.txt\n');
});

describe('命令权限', () => {
  it('记录真实执行结果；禁止的命令不执行也不询问', async () => {
    const { engine, calls, commands, approver } = await setup([
      writeFile('a.txt', 'a'),
      runCommand('cat a.txt; exit 4'),
      runCommand('git push origin main'),
      submitTask(),
    ]);
    const asked = vi.fn();
    approver.answer = asked;
    branchOf(await runToEnd(engine));
    expect(asked).not.toHaveBeenCalled();
    expect(commands()).toMatchObject([
      { id: 'cmd-001', role: 'engineer', outcome: 'executed', exitCode: 4, stdout: 'a' },
      { id: 'cmd-002', outcome: 'denied' },
    ]);
    const engineer = calls.filter(c => c.role === 'engineer');
    expect(engineer[2]!.seen).toContain('退出码：4');
    expect(engineer[3]!.seen).toContain('命令被禁止');
  });

  it('需要确认的命令：拒绝就不执行，并把用户的话告诉模型；“都同意”只对完全相同的命令有效', async () => {
    const { engine, calls, commands, approver } = await setup([
      writeFile('a.txt', 'a'),
      runCommand('rm a.txt'),
      runCommand('rm -f b.txt'),
      runCommand('rm -f b.txt'),
      runCommand('rm -f c.txt'),
      submitTask(),
    ]);
    const asked: string[] = [];
    approver.answer = ({ command }) => {
      asked.push(command);
      return command === 'rm a.txt' ? { decision: 'deny', feedback: '请保留它' } : { decision: 'always' };
    };
    branchOf(await runToEnd(engine));
    expect(asked).toEqual(['rm a.txt', 'rm -f b.txt', 'rm -f c.txt']);
    expect(commands().map(c => c.outcome)).toEqual(['rejected', 'executed', 'executed', 'executed']);
    expect(calls.filter(c => c.role === 'engineer')[2]!.seen).toContain('请保留它');
  });

  it('删除文件的工具同样要用户同意', async () => {
    const remove = { tool: 'delete_file', input: { path: 'hello.txt' } };
    const { at, engine, approver } = await setup([remove, remove, submitTask()]);
    const answers = [{ decision: 'deny' as const }, { decision: 'once' as const }];
    approver.answer = () => answers.shift();
    const branch = branchOf(await runToEnd(engine));
    expect(answers).toEqual([]);
    expect(git(at.repo, 'ls-tree', '--name-only', branch)).toBe('');
    expect(existsSync(join(at.repo, 'hello.txt'))).toBe(true);
  });

  it('密钥不会出现在日志、事件和发给模型的内容里', async () => {
    vi.stubEnv('SOME_API_KEY', 'sk-very-secret-value');
    const { engine, calls, commands } = await setup([writeFile('leak.txt', 'sk-very-secret-value'), runCommand('cat leak.txt'), submitTask()]);
    branchOf(await runToEnd(engine));
    vi.unstubAllEnvs();
    expect(commands()[0]!.stdout).toBe('[已隐藏]');
    const result = JSON.parse(calls.filter(c => c.role === 'engineer')[2]!.seen).at(-1);
    expect(JSON.stringify(result)).toContain('[已隐藏]');
  });
});

describe('测试员', () => {
  it('能运行命令，但产生的文件改动会移出分支并留有备份', async () => {
    const { at, engine, events } = await setup([writeFile('a.txt', 'a'), submitTask()], { tester: [runCommand('echo 篡改 > a.txt; echo new > b.txt')] });
    const branch = branchOf(await runToEnd(engine));
    expect(git(at.repo, 'show', `${branch}:a.txt`)).toBe('a');
    const aside = events.find(e => e.type === 'changes_set_aside');
    expect(aside).toMatchObject({ reason: 'tester' });
    expect(git(at.repo, 'show', `${(aside as { ref: string }).ref}:a.txt`)).toBe('篡改\n');
    expect(git(join(engine.listTasks()[0]!.dir, 'worktree'), 'status', '--porcelain')).toBe('');
  });

  it('只能看到代码差异，拿不到写文件的工具', async () => {
    const { engine, calls } = await setup([writeFile('a.txt', '差异内容'), submitTask()], { tester: [writeFile('a.txt', '改掉')] });
    const outcome = await runToEnd(engine);
    branchOf(outcome);
    expect(calls.find(c => c.role === 'tester')!.seen).toContain('+差异内容');
    expect(readFileSync(join(engine.listTasks()[0]!.dir, 'worktree/a.txt'), 'utf8')).toBe('差异内容');
  });
});

/** 去掉 Mastra 附加的内部时间，它不是对话内容。 */
const withoutTimes = (seen: string) => JSON.stringify(JSON.parse(seen, (key, value) => (key === 'providerOptions' ? undefined : value)));

describe('中断', () => {
  it('工程师工作时中断：已完成的任务不重做，未完成的接着原来的对话继续，保留已有改动', async () => {
    const { at, engine, events, calls, approver } = await setup(
      [writeFile('one.txt', '1'), submitTask(), writeFile('half.txt', '半成品'), runCommand('rm x')],
      {},
      ['T-1', 'T-2'],
    );
    approver.answer = () => void queueMicrotask(() => engine.interrupt());
    const stopped = await runToEnd(engine);
    expect(stopped.status).toBe('interrupted');
    expect(engine.listTasks()[0]!.status).toBe('interrupted');

    const second = await openEngine(at, { engineer: [writeFile('two.txt', '2'), submitTask()] });
    const outcome = await second.engine.resume(stopped.taskId);
    expect(outcome).toMatchObject({ commits: 2 });
    expect(git(at.repo, 'ls-tree', '--name-only', branchOf(outcome))).toBe('half.txt\nhello.txt\none.txt\ntwo.txt\n');
    expect(events.filter(e => e.type === 'step_committed')).toHaveLength(1);
    // 恢复后模型看到的，与中断前最后一次调用看到的完全相同，之前花的费用没有浪费
    expect(withoutTimes(second.calls[0]!.seen)).toBe(withoutTimes(calls.at(-1)!.seen));
    expect(second.calls[0]!.seen).toContain('half.txt');
    expect(second.events.some(e => e.type === 'changes_set_aside')).toBe(false);
  });

  it('保存的对话对应的工作目录已经不是现在这个：不接着做，半成品存为备份后重做', async () => {
    const { at, engine, approver } = await setup([writeFile('half.txt', '半成品'), runCommand('rm x')]);
    approver.answer = () => void queueMicrotask(() => engine.interrupt());
    const stopped = await runToEnd(engine);
    const file = join(engine.listTasks()[0]!.dir, 'checkpoint.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), workspace: '别处' }));
    const second = await openEngine(at, { engineer: [writeFile('a.txt', '1'), submitTask()] });
    const outcome = await second.engine.resume(stopped.taskId);
    expect(git(at.repo, 'ls-tree', '--name-only', branchOf(outcome))).toBe('a.txt\nhello.txt\n');
    expect(second.calls[0]!.seen).not.toContain('half.txt');
    expect(second.events.find(e => e.type === 'changes_set_aside')).toMatchObject({ reason: 'interrupted' });
  });

  it('中断会立即结束正在运行的命令，并且不留下假的执行记录', async () => {
    const { engine, commands } = await setup([runCommand('sleep 30.125')]);
    engine.subscribe(e => e.type === 'command_started' && setTimeout(() => engine.interrupt(), 300));
    const started = Date.now();
    expect((await runToEnd(engine)).status).toBe('interrupted');
    expect(Date.now() - started).toBeLessThan(8000);
    // pgrep 找不到进程时退出码为 1
    await vi.waitFor(() => expect(spawnSync('pgrep', ['-f', '^sleep 30[.]125$']).status).toBe(1));
    expect(commands()).toEqual([]);
  });

  it('提交之后、记录进度之前退出，恢复时不会重复提交', async () => {
    const { at, engine, approver } = await setup([writeFile('one.txt', '1'), submitTask(), runCommand('rm x')], {}, ['T-1', 'T-2']);
    approver.answer = () => void queueMicrotask(() => engine.interrupt());
    const { taskId } = await runToEnd(engine);
    rmSync(join(engine.listTasks()[0]!.dir, 'completed-tasks.json'));
    const second = await openEngine(at, { engineer: [writeFile('two.txt', '2'), submitTask()] });
    expect(await second.engine.resume(taskId)).toMatchObject({ status: 'completed', commits: 2 });
  });

  it('执行日志末尾有残行时，新记录不会丢失', async () => {
    const { at, engine, approver, commands } = await setup([runCommand('echo 1'), runCommand('rm x')]);
    approver.answer = () => void queueMicrotask(() => engine.interrupt());
    const { taskId } = await runToEnd(engine);
    appendFileSync(join(engine.listTasks()[0]!.dir, 'commands.jsonl'), '{"id":"cmd-0');
    const second = await openEngine(at, { engineer: [runCommand('echo 2'), writeFile('a', 'a'), submitTask()] });
    await second.engine.resume(taskId);
    const raw = readFileSync(join(engine.listTasks()[0]!.dir, 'commands.jsonl'), 'utf8');
    expect(raw).toContain('"command":"echo 2"');
    expect(() => commands()).toThrow(); // 残行仍在原处
    expect(raw.trim().split('\n').at(-1)).toContain('"id":"cmd-002"');
  });
});

describe('费用', () => {
  it('按价格表累计；没有价格时显示未知而不是 0', async () => {
    const { at, engine } = await setup([writeFile('a', 'a'), submitTask()]);
    const path = join(at.repo, '.crewdev/config.json');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    for (const role of Object.values(config.roles) as { model: string }[]) role.model = 'x/priced';
    config.pricing = { models: { 'x/priced': { input: 1, output: 10 } } };
    writeFileSync(path, JSON.stringify(config));
    const first = await engine.start('需求', 'full');
    // 100 个输入 token × 1 + 20 个输出 token × 10，除以一百万
    expect(engine.listTasks()[0]!.cost).toBeCloseTo(0.0003, 8);
    config.roles.architect.model = 'x/unpriced';
    writeFileSync(path, JSON.stringify(config));
    await engine.respond(first.taskId, promptOf(first).promptId, { action: 'approve' });
    expect(engine.listTasks()[0]!.cost).toBeUndefined();
  });
});
