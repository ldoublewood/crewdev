import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { Report } from '../src/engine/report/build-report.js';
import { localSource, SandboxBackend } from '../src/sandbox/sandbox-backend.js';
import { git, goodRequirements, makeRepo, openEngine, promptOf, runCommand, runToEnd, submitTask, writeFile, type Script } from '../test/helpers.js';
import { destroyAll, docker, providersUnderTest } from './providers.js';

const claim = (status: string, evidence: string[] = []) => ({ tool: 'submit_verification', input: { results: [{ criterionId: 'AC-1', status, evidence, notes: '' }] } });
const requirements = [{ tool: 'submit_requirements', input: goodRequirements }];

afterAll(() => docker.shutdown());

describe.each(providersUnderTest())('引擎在云端沙箱里完成任务：%s', (_name, provider) => {
  const started: string[] = [];
  afterEach(async () => {
    for (const id of started.splice(0)) await destroyAll(provider, { 'crew.task': id });
  });

  async function setup(script: Script, prepare: (repo: string) => void = () => {}) {
    const at = makeRepo();
    prepare(at.repo);
    git(at.repo, 'add', '-A', '-f');
    git(at.repo, 'commit', '-qm', 'files', '--allow-empty');
    const backend = () => new SandboxBackend({ provider, source: localSource(at.repo) });
    const opened = await openEngine(at, { productManager: requirements, ...script }, backend());
    opened.engine.init();
    opened.engine.subscribe(e => e.type === 'task_created' && started.push(e.taskId));
    opened.approver.answer = () => ({ decision: 'once' });
    const dir = () => opened.engine.listTasks()[0]!.dir;
    /** 在可信仓库里执行 git。 */
    const trusted = (...args: string[]) => git(join(dir(), 'repo.git'), ...args);
    const report = () => JSON.parse(readFileSync(join(dir(), 'report.json'), 'utf8')) as Report;
    return { at, backend, ...opened, dir, trusted, report };
  }

  it('安装依赖、改代码、提交、测试员新增测试、程序复核，得出建议合并；结束后不留沙箱', async () => {
    const t = await setup({
      engineer: [
        runCommand('npm install is-odd@3.0.1'),
        writeFile('src/check.js', "module.exports = n => require('is-odd')(n);\n"),
        runCommand(`node -e "process.exit(require('./src/check')(3) ? 0 : 1)"`),
        submitTask(),
      ],
      tester: [
        writeFile('test/check.test.js', "require('node:test')('奇数', () => require('node:assert').equal(require('../src/check')(5), true));\n"),
        runCommand('node --test test/check.test.js'),
        claim('passed', ['cmd-003']),
      ],
    }, repo => writeFileSync(join(repo, 'package.json'), '{"name":"x"}\n'));
    const before = git(t.at.repo, 'for-each-ref') + git(t.at.repo, 'status', '--porcelain');
    const outcome = await runToEnd(t.engine, '需求', 'lite');
    expect(outcome).toMatchObject({ status: 'completed', verdict: 'merge', commits: 2 });
    expect(t.trusted('ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort()).toEqual(['hello.txt', 'package-lock.json', 'package.json', 'src/check.js', 'test/check.test.js']);
    expect(t.report().commands.filter(c => c.recheckOf)).toMatchObject([{ exitCode: 0 }]);
    expect(t.events.find(e => e.type === 'environment_ready')).toMatchObject({ isolation: provider.name });
    expect(git(t.at.repo, 'for-each-ref') + git(t.at.repo, 'status', '--porcelain').replace('?? .crewdev/\n', '')).toBe(before.replace('?? .crewdev/\n', ''));
    expect(await provider.list({ 'crew.task': outcome.taskId })).toEqual([]);
  });

  it('等待用户确认时沙箱已暂停；换一个后台进程也能接着做', async () => {
    const t = await setup({});
    const first = await t.engine.start('需求', 'lite');
    expect(await provider.list({ 'crew.task': first.taskId })).toMatchObject([{ state: 'paused' }]);
    const second = await openEngine(t.at, { engineer: [writeFile('a.txt', 'good\n'), submitTask()], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-001'])] }, t.backend());
    expect(await second.engine.respond(first.taskId, promptOf(first).promptId, { action: 'approve' })).toMatchObject({ verdict: 'merge' });
  });

  it('二进制、可执行、符号链接、特殊文件名、被忽略但已提交的文件都原样保留', async () => {
    const binary = Buffer.from([0, 255, 10, 13, 0, 7]);
    const t = await setup(
      {
        engineer: [runCommand(`printf 'x' >> bin/run.sh && node -e "require('fs').symlinkSync('../hello.txt','bin/link2')" && printf '\\000\\377' > new.bin && rm 'a b.txt' && mkdir -p ignored && echo 1 > ignored/new.txt`), submitTask()],
        tester: [claim('unverified')],
      },
      repo => {
        mkdirSync(join(repo, 'bin'));
        mkdirSync(join(repo, 'ignored'));
        writeFileSync(join(repo, 'bin/run.sh'), '#!/bin/sh\n');
        chmodSync(join(repo, 'bin/run.sh'), 0o755);
        symlinkSync('../hello.txt', join(repo, 'bin/link'));
        writeFileSync(join(repo, 'data.bin'), binary);
        writeFileSync(join(repo, 'a b.txt'), 'x');
        writeFileSync(join(repo, '中文.txt'), 'x');
        writeFileSync(join(repo, 'ignored/kept.txt'), 'x');
        writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
        // 导出时默认会漏掉的文件
        writeFileSync(join(repo, '.gitattributes'), 'data.bin export-ignore\n');
      },
    );
    await runToEnd(t.engine, '需求', 'lite');
    const { base, head } = t.report();
    expect(t.trusted('-c', 'core.quotePath=false', 'diff', '--name-status', '--no-renames', base, head).trim().split('\n').sort()).toEqual(['A\tbin/link2', 'A\tnew.bin', 'D\ta b.txt', 'M\tbin/run.sh']);
    const tree = t.trusted('ls-tree', '-r', head);
    expect(tree).toMatch(/100755 blob \w+\tbin\/run\.sh/);
    expect(tree).toMatch(/120000 blob \w+\tbin\/link2/);
  });

  it('沙箱里篡改 .git、伪造提交、放置钩子都影响不到可信仓库和后台', async () => {
    const t = await setup({
      engineer: [
        writeFile('a.txt', 'good\n'),
        runCommand(
          `node -e "const fs=require('fs');fs.writeFileSync('.git/HEAD','ref: refs/heads/evil');fs.appendFileSync('.git/config','[core]\\n fsmonitor = touch /tmp/pwned\\n[filter \\"x\\"]\\n clean = touch /tmp/pwned\\n');fs.mkdirSync('.git/hooks',{recursive:true});fs.writeFileSync('.git/hooks/pre-commit','#!/bin/sh\\ntouch /tmp/pwned');fs.writeFileSync('.gitattributes','* filter=x\\n');fs.symlinkSync('/etc/passwd','leak')"`,
        ),
        submitTask(),
      ],
      tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])],
    });
    const outcome = await runToEnd(t.engine, '需求', 'lite');
    expect(outcome).toMatchObject({ verdict: 'merge', commits: 1 });
    expect(t.trusted('log', '--format=%s', `${t.report().base}..HEAD`)).toBe('目标\n');
    // 指向外部的符号链接只作为文字保存，后台没有读取它指向的内容
    expect(t.trusted('cat-file', 'blob', 'HEAD:leak')).toBe('/etc/passwd');
    expect(existsSync('/tmp/pwned')).toBe(false);
  });

  it('测试员改业务代码让检查通过：复核时用的是可信提交，不会得逞', async () => {
    const t = await setup({
      engineer: [writeFile('a.txt', 'bad\n'), submitTask()],
      tester: [writeFile('a.txt', 'good\n'), runCommand('sed -i s/bad/good/ a.txt'), runCommand('grep -q good a.txt'), claim('passed', ['cmd-002'])],
    });
    expect(await runToEnd(t.engine, '需求', 'lite')).toMatchObject({ verdict: 'review' });
    expect(t.report()).toMatchObject({ tamperedFiles: ['a.txt'], criteria: [{ status: 'unverified' }] });
    expect(t.calls.filter(c => c.role === 'tester')[1]!.seen).toContain('没有权限修改这个文件');
  });

  it('工作中途沙箱消失：从最近的可信提交重建并完成', async () => {
    const t = await setup({ engineer: [writeFile('half.txt', 'x'), runCommand('rm half.txt')] });
    t.approver.answer = () => void queueMicrotask(() => t.engine.interrupt());
    const stopped = await runToEnd(t.engine, '需求', 'lite');
    expect(stopped.status).toBe('interrupted');
    const [lost] = await provider.list({ 'crew.task': stopped.taskId });
    await (await provider.attach(lost!.id)).destroy();
    const second = await openEngine(t.at, { engineer: [writeFile('a.txt', 'good\n'), submitTask()], tester: [runCommand('grep -q good a.txt'), claim('passed', ['cmd-001'])] }, t.backend());
    expect(await second.engine.resume(stopped.taskId)).toMatchObject({ verdict: 'merge', commits: 1 });
    expect(t.trusted('ls-tree', '--name-only', 'HEAD')).toBe('a.txt\nhello.txt\n');
  });
});
