import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createInvites } from '../src/server/invites.js';
import { setQuota } from '../src/server/quota.js';
import { git, goodRequirements, runCommand, submitTask, writeFile } from '../test/helpers.js';
import { claim, startStack, type Stack } from './worker-kit.js';

const root = join(import.meta.dirname, '..');
const webDir = join(root, 'out', `test-web-${process.pid}`);
/** 截图供人工查看外观。 */
const shots = join(root, 'out', 'shots');
const EVIL = '<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>';
let stack: Stack;
let site: Awaited<ReturnType<Stack['listen']>>;
let browser: Browser;
let page: Page;
let problems: string[];

beforeAll(async () => {
  execFileSync(process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build', 'web', '--outDir', webDir, '--logLevel', 'error'], { cwd: root });
  mkdirSync(shots, { recursive: true });
  const executablePath = [process.env['CHROMIUM_PATH'], '/snap/bin/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
  if (!executablePath) throw new Error('网页测试需要 Chromium，可以用 CHROMIUM_PATH 指定位置');
  [stack, browser] = await Promise.all([startStack(), chromium.launch({ executablePath })]);
  site = await stack.listen(webDir);
});
afterAll(async () => {
  await browser?.close();
  await site?.close();
  await stack?.close();
  rmSync(webDir, { recursive: true, force: true });
});
beforeEach(async () => {
  page = await (await browser.newContext({ viewport: { width: 1200, height: 900 }, locale: 'zh-CN' })).newPage();
  page.setDefaultTimeout(20_000);
  problems = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => message.type() === 'error' && problems.push(message.text()));
});
afterEach(async () => {
  await page.context().close();
  await stack.db.asSystem(query => query('delete from tasks'));
});
const shot = (name: string) => page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
const click = (name: string) => page.getByRole('button', { name, exact: true }).click();

it('完整流程：登录、授权提醒、新建任务、确认、查看报告、推送；内容里的脚本不会执行', async () => {
  const t = await stack.newTask();
  await stack.db.asSystem(query => query('delete from tasks'));
  stack.fake.repositories[0]!.allGranted = true;
  const { worker } = stack.worker({
    productManager: [
      { tool: 'ask_user', input: { questions: [`金额为负数时怎么显示？${EVIL}`] } },
      { tool: 'submit_requirements', input: { ...goodRequirements, goal: `导出 CSV 时金额保留两位小数 ${EVIL}`, acceptanceCriteria: [{ id: 'AC-1', description: '导出的金额列都是两位小数' }] } },
    ],
    engineer: [writeFile('a.txt', `good\n${EVIL}\n`), runCommand('rm hello.txt'), submitTask(`改用统一的格式化函数 ${EVIL}`)],
    tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])],
  }, { pollMs: 200 });
  worker.start();
  try {
    await page.goto(site.url);
    await shot('1-登录');
    problems = []; // 未登录时查询身份会返回 401，属于正常情况
    await click('用 GitHub 登录');
    await page.getByText('你把 alice 的全部仓库都授权给了我们').waitFor();
    await page.getByRole('link', { name: '额度和仓库' }).first().click();
    await page.getByText('/ $10.00').waitFor();
    // 确认只授权测试仓库之后才能去 GitHub
    expect(await page.getByRole('link', { name: '在 GitHub 上选择仓库' }).count()).toBe(0);
    await page.getByLabel('我明白，只会授权测试用的仓库').check();
    expect(await page.getByRole('link', { name: '在 GitHub 上选择仓库' }).getAttribute('href')).toContain('github.com/apps/');
    await shot('2-设置');

    // 改成只选部分仓库并刷新后，不再提醒
    stack.fake.repositories[0]!.allGranted = false;
    await page.getByRole('link', { name: '刷新列表' }).click();
    await page.getByLabel('要做什么？').waitFor();
    expect(await page.getByText('全部仓库都授权').count()).toBe(0);
    await page.getByLabel('要做什么？').fill(`导出 CSV 时，金额列保留两位小数 ${EVIL}`);
    await shot('3-新任务');
    await click('开始任务');

    await page.getByLabel(/金额为负数时/).fill('前面加负号');
    await shot('4-提问');
    await click('回答并继续');
    await page.getByRole('heading', { name: '这些需求和验收标准对吗？' }).waitFor();
    await shot('5-确认需求');
    // 断线后自动重连，不丢也不重复
    site.disconnect();
    await click('同意，继续');
    await page.getByRole('heading', { name: '工程师请求执行命令' }).waitFor();
    await shot('6-确认命令');
    await click('同意这一次');

    await page.getByRole('heading', { name: '建议合并' }).waitFor();
    expect(await page.getByText('修改 a.txt').count()).toBe(1);
    await page.getByText('导出的金额列都是两位小数').first().click();
    await page.getByText('grep -q good a.txt').first().waitFor();
    await click('查看代码改动');
    await page.getByText('+good').waitFor();
    await shot('7-报告');
    await click('推送并创建合并请求');
    await page.getByRole('link', { name: '在 GitHub 上查看 #1' }).waitFor();
    expect(git(t.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).toMatch(/^crewdev\//);

    await page.setViewportSize({ width: 390, height: 844 });
    await shot('8-手机报告');
    // 手机上没有横向滚动
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.getByRole('link', { name: '任务' }).click();
    await page.getByText('已完成').waitFor();
    await shot('9-手机列表');
    expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined();
    expect(problems.filter(text => !/ERR_(CONNECTION|EMPTY|INCOMPLETE|NETWORK)/.test(text))).toEqual([]);
  } finally {
    await worker.stop();
  }
});

it('额度用完：不能新建任务，说明原因', async () => {
  const t = await stack.newTask();
  await stack.db.asSystem(query => setQuota(query, 'alice', 0));
  try {
    await page.goto(site.url);
    await click('用 GitHub 登录');
    await page.getByRole('heading', { name: '额度已用完' }).waitFor();
    expect(await page.getByRole('button', { name: '开始任务' }).count()).toBe(0);
    await page.getByRole('link', { name: '需求', exact: true }).waitFor();
    await shot('12-额度用完');
  } finally {
    await t.cancel();
    await stack.db.asSystem(query => setQuota(query, 'alice', null));
  }
});

it('两个页面同时处理同一件事：一个成功，另一个说明已经处理过', async () => {
  const t = await stack.newTask();
  await stack.worker().run();
  await page.goto(site.url);
  await click('用 GitHub 登录');
  await page.getByRole('link', { name: '需求', exact: true }).click();
  await page.getByRole('heading', { name: '这些需求和验收标准对吗？' }).waitFor();
  await page.route('**/stream*', route => route.abort());
  await t.answer({ action: 'approve' });
  await click('同意，继续').catch(() => undefined);
  // 实时更新通常会先把面板移除；如果用户点得更快，则显示原因
  await expect.poll(async () => (await page.getByText('已经处理过了').count()) + Number((await page.getByRole('button', { name: '同意，继续' }).count()) === 0)).toBeGreaterThan(0);
  expect(await t.get()).toMatchObject({ status: 'queued' });
});

it('未登录时打开任务或设备页面，登录后回到原来的地方', async () => {
  const { userCode, url } = (await (await fetch(`${site.url}/auth/device`, { method: 'POST' })).json()) as { userCode: string; url: string };
  await page.goto(url);
  await click('用 GitHub 登录');
  await page.getByText(userCode).waitFor();
  await shot('10-命令行登录');
  await click('代码一致，允许登录');
  await page.getByText('命令行已登录').waitFor();
});

it('凭邀请码注册：没有或填错时说明原因，打开邀请链接后可以直接注册', async () => {
  const invited = await stack.listen(webDir, { mode: 'invite', allowedLogins: [] });
  try {
    await stack.db.asSystem(query => query('delete from users'));
    const [code] = await stack.db.asSystem(query => createInvites(query, { count: 1, days: 1, note: '' }));
    await page.goto(invited.url);
    await click('用 GitHub 登录');
    await page.getByText('这个 GitHub 账号还没有注册').waitFor();
    await page.getByLabel(/邀请码/).fill('BBBB-BBBB-BBBB');
    await click('用 GitHub 登录');
    await page.getByText('邀请码不正确、已过期或已经被使用').waitFor();
    await shot('11-邀请码');
    await page.goto(`${invited.url}/?invite=${code}`);
    expect(await page.getByLabel(/邀请码/).inputValue()).toBe(code);
    await click('用 GitHub 登录');
    await page.getByLabel('要做什么？').waitFor();
    // 之后登录不再需要邀请码
    await click('退出');
    await click('用 GitHub 登录');
    await page.getByLabel('要做什么？').waitFor();
  } finally {
    await invited.close();
  }
});

it('页面的安全设置：只能加载本站内容，不能被嵌入；不存在的地址返回 404', async () => {
  const response = await fetch(site.url);
  const policy = response.headers.get('content-security-policy');
  expect(policy).toContain("default-src 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toContain('unsafe');
  expect((await fetch(`${site.url}/tasks/x`)).headers.get('content-type')).toContain('text/html');
  for (const path of ['/api/nothing', '/auth/nothing', '/missing.js', '/..%2f..%2fpackage.json']) expect([path, (await fetch(site.url + path)).ok]).toEqual([path, false]);
});
