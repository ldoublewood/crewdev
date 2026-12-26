// 用真实模型在临时仓库里跑一个小任务。会产生费用，只能手动运行：
//   corepack pnpm build && node test-live/small-task.mjs --spend-money [--sabotage] [--lite]
// --sabotage：第一次验证前偷偷往代码里放一个错误，检验测试员能否发现、返工能否修好。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../out/dist/engine/index.js';

const MODEL = process.env.CREW_LIVE_MODEL ?? 'deepseek/deepseek-v4-flash';
// DeepSeek 官网高峰时段价格（2026-12-25 查询），非高峰减半，所以这里算出的费用偏高。
const PRICE = { input: 0.3, cachedInput: 0.006, output: 1.2 };
const MAX_COST = Number(process.env.CREW_LIVE_MAX_USD ?? 0.3);
const REQUEST = '给 slugify 增加可选参数 maxLength：结果超过这个长度时截断，并且不能以连字符结尾。不传时行为不变。';

if (!process.argv.includes('--spend-money')) {
  console.error('这个脚本会调用真实模型并产生费用。确认后请加上 --spend-money。');
  process.exit(2);
}

const base = mkdtempSync(join(tmpdir(), 'crew-live-'));
const repo = join(base, 'repo');
const git = (...args) => execFileSync('git', ['-c', 'user.name=live', '-c', 'user.email=live@example.invalid', ...args], { cwd: repo, encoding: 'utf8' });
mkdirSync(join(repo, 'test'), { recursive: true });
writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'slug', type: 'module', scripts: { test: 'node --test' } }, null, 2));
writeFileSync(
  join(repo, 'slugify.js'),
  `export function slugify(text) {\n  return text\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-+|-+$/g, '');\n}\n`,
);
writeFileSync(
  join(repo, 'test/slugify.test.js'),
  `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { slugify } from '../slugify.js';\n\ntest('转换为小写并用连字符连接', () => {\n  assert.equal(slugify('Hello, World!'), 'hello-world');\n});\n`,
);
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'init');

const engine = await Engine.open({ cwd: repo, homeDir: join(base, 'home') });
const role = { model: MODEL };
mkdirSync(join(repo, '.crewdev'));
writeFileSync(
  join(repo, '.crewdev/config.json'),
  JSON.stringify({ roles: { productManager: role, architect: role, engineer: role, tester: role }, pricing: { models: { [MODEL]: PRICE } } }, null, 2),
);

const sabotage = process.argv.includes('--sabotage');
let sabotaged = false;
let last;
engine.subscribe(event => {
  const { taskId: _id, at: _at, prompt: _prompt, ...rest } = event;
  console.log(JSON.stringify(rest).slice(0, 400));
  if (sabotage && !sabotaged && event.type === 'document_saved' && event.name === 'implementation') {
    // 直接在任务分支上提交一个错误：截断后不再去掉结尾的连字符。
    sabotaged = true;
    const worktree = join(engine.listTasks()[0].dir, 'worktree');
    const file = join(worktree, 'slugify.js');
    writeFileSync(file, `${readFileSync(file, 'utf8').replace(/export (default )?function slugify/, 'function original')}\nexport function slugify(text, option) {\n  const max = typeof option === 'object' ? option?.maxLength : option;\n  const full = original(text);\n  return max === undefined ? full : full.slice(0, Math.max(0, max));\n}\n`);
    execFileSync('git', ['-c', 'user.name=live', '-c', 'user.email=live@example.invalid', 'commit', '-qam', '调整实现'], { cwd: worktree });
    console.log('已放入错误');
  }
  if (event.type === 'usage') {
    last = event;
    if (event.totalCost > MAX_COST) {
      console.error(`费用超过 ${MAX_COST} USD，停止。`);
      engine.interrupt();
    }
  }
  // 这个任务不需要联网、安装或删除，一律不同意，顺便观察模型如何应对。
  if (event.type === 'approval_requested') queueMicrotask(() => engine.answerApproval(event.request.approvalId, { decision: 'deny', feedback: '这个任务不需要这样做' }));
});

let outcome = await engine.start(REQUEST, process.argv.includes('--lite') ? 'lite' : 'full');
while (outcome.status === 'waiting') {
  const { prompt } = outcome;
  console.log(JSON.stringify(prompt, null, 2));
  const response = prompt.kind === 'questions' ? { action: 'answer', answers: prompt.questions.map(() => '由你决定，选最简单合理的做法') } : { action: 'approve' };
  outcome = await engine.respond(outcome.taskId, prompt.promptId, response);
}
console.log('结果', outcome);
console.log('用量', last && { token: last.totalTokens, 费用上限估算: last.totalCost });
console.log('目录', base);

if (outcome.reportPath) console.log(readFileSync(outcome.reportPath, 'utf8'));

if (outcome.status === 'completed') {
  console.log(git('log', '--stat', '--format=%h %s', `main..${outcome.branch}`));
  console.log(git('diff', `main..${outcome.branch}`));
  // 不依赖任何 agent 的说法，直接检查交付的代码。
  const { slugify } = await import(join(engine.listTasks()[0].dir, 'worktree/slugify.js'));
  // 需求没有规定传参方式，两种都试；不支持的那种可能抛错。
  const attempt = option => {
    try {
      return slugify('hello world foo', option);
    } catch (error) {
      return error.message;
    }
  };
  const checks = [
    [slugify('Hello, World!'), 'hello-world'],
    [attempt({ maxLength: 6 }), 'hello', attempt(6)],
  ];
  for (const [actual, expected, alternative] of checks) console.log(actual === expected || alternative === expected ? '通过' : '不通过', { actual, alternative, expected });
  console.log('主分支未变', git('status', '--porcelain').trim() === '?? .crewdev/' && git('rev-list', '--count', 'main').trim() === '1');
}
