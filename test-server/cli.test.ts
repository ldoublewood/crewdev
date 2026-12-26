import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { parseEvents } from '../src/cli/cloud/client.js';
import { parseGitHubUrl } from '../src/cli/cloud/local-repository.js';
import { parseRun } from '../src/cli/parse-run.js';
import { git, submitTask, writeFile, runCommand } from '../test/helpers.js';
import { claim, startStack, type Stack } from './worker-kit.js';

const root = join(import.meta.dirname, '..');
const dist = join(root, 'out', `test-dist-cli-${process.pid}`);
const home = mkdtempSync(join(tmpdir(), 'crew-cli-'));
let stack: Stack;
let site: Awaited<ReturnType<Stack['listen']>>;

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json', '--outDir', dist, '--noCheck'], { cwd: root });
  stack = await startStack();
  site = await stack.listen();
});
afterAll(async () => {
  await site?.close();
  await stack?.close();
  for (const dir of [dist, home]) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => stack.db.asSystem(query => query('delete from tasks')));

/** 运行真实的命令行程序。tty 为 true 时提供模拟终端，可以输入按键。 */
function cli(args: string[], { cwd = root, tty = false } = {}) {
  const command = [process.execPath, join(dist, 'cli/main.js'), ...args];
  const env = { PATH: process.env['PATH'], HOME: home, CREWDEV_HOME: home, TERM: 'xterm' };
  const child = tty ? spawn('script', ['-qec', `stty cols 160; ${command.map(a => `'${a}'`).join(' ')}`, '/dev/null'], { cwd, env }) : spawn(command[0]!, command.slice(1), { cwd, env });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (output += String(chunk)));
  return {
    child,
    output: () => output,
    see: (text: string) => vi.waitFor(() => expect(output).toContain(text), { timeout: 30_000 }),
    press: (keys: string) => child.stdin.write(keys),
    done: new Promise<number | null>(resolve => child.on('close', resolve)),
  };
}

async function logIn() {
  const login = cli(['login', site.url]);
  await login.see('核对网页上的代码');
  const code = login.output().match(/code=([A-Z-]+)/)![1]!;
  const alice = await stack.logIn('alice');
  expect((await alice.post('/api/device/approve', { userCode: code })).status).toBe(200);
  expect(await login.done).toBe(0);
  expect(login.output()).toContain('用户 alice');
}

it('登录：在网页上同意后完成；令牌文件只有自己能读；退出后令牌失效', async () => {
  await logIn();
  const file = join(home, 'cloud.json');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const { token } = JSON.parse(readFileSync(file, 'utf8')) as { token: string };
  const me = () => fetch(`${site.url}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  expect((await me()).status).toBe(200);
  // 命令行的令牌不能用来再登录别的设备
  const { userCode } = (await (await fetch(`${site.url}/auth/device`, { method: 'POST' })).json()) as { userCode: string };
  expect((await fetch(`${site.url}/api/device/approve`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ userCode }) })).status).toBe(403);
  const out = cli(['logout']);
  expect(await out.done).toBe(0);
  expect((await me()).status).toBe(401);
  const watch = cli(['watch', '20260101-000000']);
  expect(await watch.done).toBe(1);
  expect(watch.output()).toContain('还没有登录');
});

it('设备代码只能使用一次，未同意时拿不到令牌', async () => {
  const post = async (path: string, body?: object) => (await fetch(site.url + path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<any>;
  const { deviceCode, userCode } = await post('/auth/device');
  expect(await post('/auth/device/token', { deviceCode })).toEqual({ status: 'pending' });
  const alice = await stack.logIn('alice');
  expect((await alice.post('/api/device/approve', { userCode })).status).toBe(200);
  expect((await (await stack.logIn('bob')).post('/api/device/approve', { userCode })).status).toBe(404);
  expect(await post('/auth/device/token', { deviceCode })).toMatchObject({ status: 'approved' });
  expect(await post('/auth/device/token', { deviceCode })).toEqual({ status: 'expired' });
});

it('不加密的外网地址拒绝登录', async () => {
  const login = cli(['login', 'http://example.com']);
  expect(await login.done).toBe(1);
  expect(login.output()).toContain('必须以 https:// 开头');
});

it('run --cloud 在云端创建任务并提醒未推送的改动；approve 处理确认；watch 看到完成', async () => {
  await logIn();
  const t = await stack.newTask();
  await stack.db.asSystem(query => query('delete from tasks'));
  // 本机仓库：origin 指向 GitHub，有未推送的提交和未提交的改动
  git(t.repo, 'remote', 'add', 'origin', 'git@github.com:alice/app.git');
  writeFileSync(join(t.repo, 'new.txt'), 'x');
  const { worker } = stack.worker({ engineer: [writeFile('a.txt', 'good\n'), runCommand('rm hello.txt'), submitTask()], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])] }, { pollMs: 200 });
  worker.start();
  try {
    const run = cli(['run', '加一个文件', '--cloud', '--model', 'deepseek/deepseek-v4-flash'], { cwd: t.repo });
    // 不是交互式终端：停在需要确认的地方，并说明怎么继续
    expect(await run.done, run.output()).toBe(3);
    expect(run.output()).toContain('1 处未提交的改动，云端看不到');
    expect(run.output()).toMatch(/\d 个提交还没有推送/);
    const id = run.output().match(/云端任务 (\S+) 已创建/)![1]!;
    expect(run.output()).toContain(`crewdev approve ${id}`);

    const approve = cli(['approve', id], { tty: true });
    await approve.see('需求和验收标准是否正确');
    approve.press('\r');
    expect(await approve.done, approve.output()).toBe(0);

    // 在交互式终端里，watch 会直接询问
    const watch = cli(['watch', id], { tty: true });
    await watch.see('rm hello.txt');
    await watch.see('是否同意');
    watch.press('\r');
    expect(await watch.done, watch.output()).toBe(0);
    expect(watch.output()).toContain('任务已完成');
    // 每条事件只显示一次
    expect(watch.output().split('修改文件：a.txt')).toHaveLength(2);
  } finally {
    await worker.stop();
  }
});

it('Ctrl+C 只是离开，任务继续；cancel 才会取消', async () => {
  await logIn();
  const t = await stack.newTask();
  const watch = cli(['watch', t.id]);
  await watch.see('排队中');
  // 断线后自动重连
  site.disconnect();
  watch.child.kill('SIGINT');
  expect(await watch.done).toBe(130);
  expect(watch.output()).toContain('任务仍在云端继续');
  expect(await t.get()).toMatchObject({ status: 'queued', cancelRequested: false });
  expect(await cli(['cancel', t.id]).done).toBe(0);
  expect(await t.get()).toMatchObject({ cancelRequested: true });
  const other = cli(['cancel', '20260101-000000']);
  expect(await other.done).toBe(1);
  expect(other.output()).toContain('没有找到');
});

it('解析参数和仓库地址', async () => {
  expect(parseRun(['--full', '做', '这个', '--cloud'])).toEqual({ request: '做 这个', mode: 'full', cloud: true });
  expect(parseRun(['需求', '--cloud', '--model', 'a/b', '--repo', 'o/r'])).toEqual({ request: '需求', mode: 'lite', cloud: true, model: 'a/b', repository: 'o/r' });
  for (const wrong of [[], ['--cloud'], ['--clout', '需求'], ['需求', '--clout'], ['需求', '--model']]) expect(parseRun(wrong), wrong.join(' ')).toBeUndefined();
  for (const url of ['git@github.com:o/r.git', 'https://github.com/o/r', 'https://github.com/o/r.git', 'ssh://git@github.com/o/r.git']) expect(parseGitHubUrl(url)).toBe('o/r');
  for (const url of ['https://gitlab.com/o/r.git', 'https://github.com.evil.com/o/r', '/home/x/r']) expect(parseGitHubUrl(url)).toBeUndefined();
  // 内容可能在任意位置被切开，包括一个汉字的中间
  const bytes = new TextEncoder().encode('event: log\nid: 1\ndata: {"a":"中文"}\n\n:\n\nevent: task\ndata: {}\n\n');
  const stream = new ReadableStream<Uint8Array>({ start: c => (bytes.forEach(b => c.enqueue(new Uint8Array([b]))), c.close()) });
  const events = [];
  for await (const event of parseEvents(stream)) events.push(event);
  expect(events).toEqual([{ event: 'log', data: '{"a":"中文"}' }, { event: 'task', data: '{}' }]);
});
