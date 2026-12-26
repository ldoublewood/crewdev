import { describe, expect, it } from 'vitest';
import { classifyCommand } from '../src/engine/execution/command-policy.js';

const ctx = { root: '/work/task', isolated: true, allowPrefixes: [] as string[] };
const decide = (command: string, extra = {}) => classifyCommand(command, { ...ctx, ...extra }).decision;

describe('允许', () => {
  it.each([
    'npm test',
    'npm run build -- --watch=false',
    'pnpm test src/a.test.ts',
    'node --test',
    'node -e "console.log(1)"',
    'python3 -m pytest -q',
    'go test ./...',
    'cargo test',
    'git status --short',
    'git diff HEAD~1 -- src',
    'git log --oneline | head -5',
    'ls -la && cat package.json',
    'cd src && ls ..',
    'grep -rn "a > b" src',
    "grep '$HOME' README.md",
    'echo hi > out.txt 2>&1',
    'npm test 2>/dev/null',
    'mkdir -p a/b && touch a/b/c',
    'cat /work/task/a.txt',
    'timeout 30 npm test',
    'corepack pnpm test',
    'corepack yarn run build',
    '.venv/bin/python -m pytest -q',
    "sed -i '/debug/d' src/a.js",
    'cp a.txt b.txt',
    'npm test; echo "EXIT=$?"',
    'npm test; echo $?',
    'NODE_ENV=test npm test',
    './node_modules/.bin/vitest run',
  ])('%s', command => expect(decide(command)).toBe('allow'));
});

describe('需要确认', () => {
  it.each([
    'npm install',
    'npm i lodash',
    'npm',
    'pnpm add zod',
    'corepack pnpm install',
    'corepack enable',
    'corepack prepare pnpm@9',
    'npx cowsay hi',
    'npm exec cowsay',
    'pip install requests',
    'python3 -m pip install requests',
    'curl https://example.com',
    'rm a.txt',
    'rm -rf dist',
    'find . -name "*.log" -delete',
    'find . -exec cat {} ;',
    'bash -c "ls"',
    'eval ls',
    'ls | xargs cat',
    'echo $(ls)',
    'echo `ls`',
    'cat $FILE',
    'echo "$?$(ls)"',
    'cat /etc/passwd',
    'cat ~/.bashrc',
    'cat ../other/file',
    'unknown-tool --flag',
    '$CMD x',
    'for f in *; do cat $f; done',
    'cat <<EOF\nhi\nEOF',
    'echo "没有结束的引号',
    '',
  ])('%s', command => expect(decide(command)).toBe('confirm'));
});

describe('禁止', () => {
  it.each([
    'sudo ls',
    'ls; sudo rm x',
    'ls\nsudo rm x',
    '/usr/bin/sudo ls',
    'FOO=1 sudo ls',
    'env sudo ls',
    'timeout 5 sudo ls',
    'corepack pnpm test && sudo ls',
    '(sudo ls)',
    'echo $(sudo ls)',
    'su'+'do ls',
    's"u"do ls',
    'git push',
    'git commit -m x',
    'git checkout main',
    'git -C /other status',
    'git -c core.pager=x log',
    'git config user.name x',
    'git diff --output=x',
    'git fetch',
    'rm -rf /',
    'rm -rf ~/x',
    'rm ../x',
    'echo x > /etc/hosts',
    'echo x > ../x',
    'echo x >> /tmp/x',
    'cp a /work/other/a',
    'cp a /work/task-other/a',
    'cd .. && ls',
    'cd /etc && cat passwd',
    'cd src && rm ../../x',
    'echo x > .git',
    'rm -rf .git',
    'rm .GIT/config',
    'sed -i s/a/b/ /etc/hosts',
    'sed -i -e s/a/b/ ../x',
    'mv a -t --target-directory=/etc',
    'tee /etc/x',
    'dd if=a of=/dev/sda',
    'echo "$?"; sudo ls',
    'echo $? > ../x',
  ])('%s', command => expect(decide(command)).toBe('deny'));
});

it('确认过的联网命令才放开网络', () => {
  expect(classifyCommand('npm install', ctx).network).toBe(true);
  expect(classifyCommand('rm a.txt', ctx).network).toBe(false);
  expect(classifyCommand('curl x && sudo ls', ctx)).toMatchObject({ decision: 'deny', network: false });
});

it('已经装在依赖里的命令直接运行，没装的会联网下载所以要确认', () => {
  const hasLocalBin = (name: string) => name === 'vitest';
  for (const command of ['npx vitest run', 'pnpm vitest run', 'pnpm exec vitest', 'corepack pnpm vitest run', 'yarn vitest']) {
    expect(decide(command, { hasLocalBin }), command).toBe('allow');
    expect(decide(command, { hasLocalBin, isolated: false }), command).toBe('confirm');
  }
  for (const command of ['npx cowsay', 'npx --yes vitest', 'npx vitest@latest', 'npx ../vitest', 'pnpm dlx vitest', 'pnpm add vitest', 'npm exec vitest']) {
    expect(decide(command, { hasLocalBin }), command).not.toBe('allow');
  }
  for (const command of ['pnpm test:types', 'yarn lint:fix', 'pnpm build']) expect(decide(command), command).toBe('allow');
  expect(decide('pnpm vitest && sudo ls', { hasLocalBin })).toBe('deny');
});

it('没有系统隔离时，内联脚本和本地可执行文件也要确认', () => {
  expect(decide('node -e "1"', { isolated: false })).toBe('confirm');
  expect(decide('./run.sh', { isolated: false })).toBe('confirm');
  expect(decide('npm test', { isolated: false })).toBe('allow');
});

it('配置放行的前缀只跳过确认，不能解除禁止，也不能夹带其他命令', () => {
  const allowPrefixes = ['npm ci', 'sudo ls', 'rm'];
  expect(decide('npm ci', { allowPrefixes })).toBe('allow');
  expect(decide('npm ci --offline', { allowPrefixes })).toBe('allow');
  expect(decide('npm cinema', { allowPrefixes })).toBe('confirm');
  expect(decide('npm ci && curl x', { allowPrefixes })).toBe('confirm');
  expect(decide('npm ci $(curl x)', { allowPrefixes })).toBe('confirm');
  expect(decide('sudo ls', { allowPrefixes })).toBe('deny');
  expect(decide('rm ../x', { allowPrefixes })).toBe('deny');
});
