import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SandboxGoneError, type Sandbox } from '../src/sandbox/types.js';
import { destroyAll, docker, providersUnderTest } from './providers.js';

afterAll(() => docker.shutdown());

/** 两种沙箱必须通过同一套测试，业务代码才能不关心用的是哪一种。 */
describe.each(providersUnderTest())('沙箱接口：%s', (_name, provider) => {
  const labels = { 'crew.test': randomUUID() };
  const spec = { labels };
  let sandbox: Sandbox;
  const sh = (command: string, timeoutMs = 30_000, target = sandbox) => target.exec(command, { timeoutMs });
  const status = async (url: string) => (await sh(`curl -s -o /dev/null -m 8 -w '%{http_code}' ${url}; true`)).stdout;

  beforeAll(async () => {
    sandbox = await provider.create(spec);
  });
  afterAll(async () => {
    await destroyAll(provider, labels);
    await vi.waitFor(async () => expect(await provider.list(labels)).toEqual([]), { timeout: 20_000, interval: 1000 });
  });

  it('以普通用户运行，不能提权，工具齐全', async () => {
    expect((await sh('id -u')).stdout.trim()).toBe('1000');
    for (const command of ['sudo -n id', 'su -c id </dev/null', 'su user -c id </dev/null']) expect((await sh(command)).exitCode, command).not.toBe(0);
    expect((await sh('grep CapEff /proc/self/status')).stdout).toContain('0000000000000000');
    expect((await sh('pwd && node -v && git --version && python3 --version && rg --version')).exitCode).toBe(0);
    expect((await sh('pwd')).stdout.trim()).toBe('/workspace');
  });

  it('如实返回退出码、输出和超时，超时后进程不再继续', async () => {
    expect(await sh('echo out; echo err >&2; exit 3')).toMatchObject({ exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
    expect(await sh('(sleep 3; echo x > late.txt) & sleep 60', 1000)).toMatchObject({ exitCode: 124, timedOut: true });
    await sandbox.killProcesses();
    await new Promise(resolve => setTimeout(resolve, 3500));
    expect((await sh('test -e late.txt')).exitCode).not.toBe(0);
  });

  it('中断会结束正在运行的命令', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = sandbox.exec('sleep 60', { timeoutMs: 80_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 1000);
    expect((await running).exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('文件内容原样往返，包括二进制和特殊文件名', async () => {
    const content = Buffer.from([0, 1, 2, 255, 10, 13, 39, 34]);
    for (const path of ['deep/dir/a.bin', "it's $(touch hacked) `x`.txt", '-rf', '中文 名.txt']) {
      await sandbox.writeFile(path, content);
      expect((await sandbox.readFile(path)).equals(content), path).toBe(true);
    }
    expect((await sh('test -e hacked')).exitCode).not.toBe(0);
    const large = Buffer.alloc(1_500_000, 'ab\n');
    await sandbox.writeFile('large.bin', large);
    expect((await sandbox.readFile('large.bin')).equals(large)).toBe(true);
    await sandbox.writeFile('empty', Buffer.alloc(0));
    expect(await sandbox.readFile('empty')).toHaveLength(0);
    await expect(sandbox.readFile('missing.txt')).rejects.toThrow();
  });

  it('默认断网，包括元数据地址、内网和域名查询', async () => {
    for (const url of ['https://registry.npmjs.org/', 'https://example.com/', 'http://169.254.169.254/', 'http://10.0.0.1/', 'https://1.1.1.1/', '--noproxy "*" https://1.1.1.1/']) {
      expect(await status(url), url).toBe('000');
    }
    const dns = `node -e "const {Resolver}=require('dns');const r=new Resolver({timeout:2000,tries:1});r.setServers(['8.8.8.8']);r.resolve4('example.com',e=>process.exit(e?1:0))"`;
    expect((await sh(dns)).exitCode).toBe(1);
  });

  it('放行后只能访问依赖安装源，关闭后立即断开', async () => {
    await sandbox.setNetwork('packages');
    await vi.waitFor(async () => expect(await status('https://registry.npmjs.org/is-odd')).toBe('200'), { timeout: 20_000, interval: 1000 });
    expect(await status('https://pypi.org/simple/six/')).toBe('200');
    for (const url of ['https://example.com/', 'https://github.com/', 'http://169.254.169.254/', 'https://1.1.1.1/', 'http://registry.npmjs.org:8080/']) {
      expect(await status(url), url).toBe('000');
    }
    expect(await sh('mkdir -p pkg && cd pkg && npm init -y >/dev/null && npm install is-odd@3.0.1 && ls node_modules/is-odd', 60_000)).toMatchObject({ exitCode: 0 });
    await sandbox.setNetwork('offline');
    expect(await status('https://registry.npmjs.org/is-odd')).toBe('000');
  });

  it('暂停后文件保留，重新连接可以恢复，恢复后仍是断网并且达到安全要求', async () => {
    await sandbox.writeFile('keep.txt', Buffer.from('改动'));
    await sandbox.setNetwork('packages');
    await sandbox.pause();
    expect(await provider.list(labels)).toMatchObject([{ id: sandbox.id, state: 'paused', labels }]);
    // 模拟后台重启：只凭编号重新连接
    sandbox = await provider.attach(sandbox.id);
    await sandbox.resume();
    expect((await provider.list(labels))[0]!.state).toBe('running');
    expect((await sandbox.readFile('keep.txt')).toString()).toBe('改动');
    expect(await status('https://registry.npmjs.org/is-odd')).toBe('000');
    expect(await status('http://169.254.169.254/')).toBe('000');
    expect((await sh('sudo -n id || su -c id </dev/null')).exitCode).not.toBe(0);
  });

  it('环境变量里没有后台的密钥', async () => {
    vi.stubEnv('SOME_API_KEY', 'sk-should-not-appear');
    const { stdout } = await sh('env; cat /proc/*/environ 2>/dev/null | tr "\\0" "\\n"');
    vi.unstubAllEnvs();
    expect(stdout).not.toMatch(/sk-should-not-appear|E2B_API_KEY|DEEPSEEK/);
  });

  it('销毁可以重复调用，销毁后连接会明确报错，不会悄悄新建', async () => {
    const other = await provider.create(spec);
    expect(await provider.list(labels)).toHaveLength(2);
    await other.destroy();
    await other.destroy();
    await expect(provider.attach(other.id)).rejects.toBeInstanceOf(SandboxGoneError);
    // 服务商的列表更新可能有延迟
    await vi.waitFor(async () => expect(await provider.list(labels)).toHaveLength(1), { timeout: 20_000, interval: 1000 });
  });
});
