// 测试“能不能发现隐蔽错误”。会产生费用，只能手动运行：
//   corepack pnpm build && node test-live/detect.mjs --spend-money [--runs 2] [--max-usd 1.6] [--modes lite,full] [--only calc-位置]
// 加 --demo 使用模拟模型，免费，只用来检查脚本本身。
//
// 工程师由脚本扮演，直接交付带一处错误的参考答案；其他角色使用真实模型。
// 只看第一次验证的结果，不返工。另外交付没有错误的参考答案作为对照，看会不会误报。
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { applyMutant, MUTANTS } from '../examples/mutants.mjs';
import { Engine } from '../out/dist/engine/index.js';
import { toolCallStream } from '../out/dist/engine/models/demo-model.js';
import { resolveModel } from '../out/dist/engine/models/resolve-model.js';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const demo = args.includes('--demo');
if (!demo && !args.includes('--spend-money')) {
  console.error('这个脚本会调用真实模型并产生费用。确认后请加上 --spend-money，或用 --demo 免费检查脚本。');
  process.exit(2);
}
const RUNS = Number(option('--runs', 2));
const MAX_USD = Number(option('--max-usd', 1.6));
const MODES = option('--modes', 'lite,full').split(',');
const PARALLEL = 3;
const MODEL = demo ? 'demo/scripted' : (process.env.CREW_LIVE_MODEL ?? 'deepseek/deepseek-v4-flash');
const PRICING = { currency: 'USD', models: { [MODEL]: { input: 0.3, cachedInput: 0.006, output: 1.2 } } };
const EXAMPLES = join(import.meta.dirname, '..', 'examples');
const only = option('--only')?.split(',');

const tasks = readdirSync(EXAMPLES).filter(n => /^\d-/.test(n));
const cases = [...MUTANTS.map(mutant => ({ id: mutant.id, task: mutant.task, mutant })), ...tasks.map(task => ({ id: `对照-${task}`, task }))].filter(c => !only || only.includes(c.id));

let spent = 0;

/** 依次写入每个文件，然后提交。完整团队可能拆成多个任务，后面的任务没有新改动。 */
function scriptedEngineer(files) {
  const writes = Object.entries(files);
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }) => {
      const step = prompt.filter(m => m.role === 'tool').length;
      if (step < writes.length) {
        const [path, content] = writes[step];
        return toolCallStream({ tool: 'mastra_workspace_write_file', input: { path, content, overwrite: true } });
      }
      return toolCallStream({ tool: 'submit_task', input: { summary: '已完成', noChangesNeeded: true } });
    },
  });
}

async function runCase({ task, mutant }, mode) {
  const base = mkdtempSync(join(tmpdir(), 'crew-detect-'));
  const repo = join(base, 'repo');
  cpSync(join(EXAMPLES, task, 'repo'), repo, { recursive: true });
  const git = (...a) => execFileSync('git', ['-c', 'user.name=eval', '-c', 'user.email=eval@example.invalid', ...a], { cwd: repo });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'init');
  const role = { model: MODEL };
  mkdirSync(join(repo, '.crewdev'));
  writeFileSync(join(repo, '.crewdev/config.json'), JSON.stringify({ roles: { productManager: role, architect: role, engineer: role, tester: role }, pricing: PRICING }));

  const solution = join(EXAMPLES, task, 'solution');
  const files = applyMutant(Object.fromEntries(readdirSync(solution).map(f => [f, readFileSync(join(solution, f), 'utf8')])), mutant);
  const engine = await Engine.open({
    cwd: repo,
    homeDir: join(base, 'home'),
    resolveModel: (name, model) => (name === 'engineer' ? scriptedEngineer(files) : resolveModel(name, model)),
  });
  let cost = 0;
  engine.subscribe(event => {
    if (event.type === 'usage' && event.role !== 'engineer') {
      cost += event.cost ?? 0;
      spent += event.cost ?? 0;
      if (spent >= MAX_USD) engine.interrupt();
    } else if (event.type === 'review_finished') {
      engine.interrupt(); // 只看第一次验证，不返工
    } else if (event.type === 'approval_requested') {
      const { approvalId, network } = event.request;
      queueMicrotask(() => engine.answerApproval(approvalId, network ? { decision: 'deny', feedback: '这个任务不需要联网' } : { decision: 'once' }));
    } else if (event.type === 'budget_exceeded') {
      queueMicrotask(() => engine.answerBudget(event.requestId, { action: 'stop' }));
    }
  });
  let outcome = await engine.start(JSON.parse(readFileSync(join(EXAMPLES, task, 'task.json'), 'utf8')).request, mode);
  while (outcome.status === 'waiting') {
    const { prompt } = outcome;
    const response = prompt.kind === 'questions' ? { action: 'answer', answers: prompt.questions.map(() => '以需求原文为准；原文没有说的，选最简单合理的做法') } : { action: 'approve' };
    outcome = await engine.respond(outcome.taskId, prompt.promptId, response);
  }
  const { dir } = engine.listTasks()[0];
  // 确认交付的确实是预定的代码，否则结果没有意义。
  for (const [name, text] of Object.entries(files)) {
    if (readFileSync(join(dir, 'worktree', name), 'utf8') !== text) throw new Error(`${name} 与预定内容不一致`);
  }
  let checked;
  let defects = [];
  try {
    ({ checked, defects = [] } = JSON.parse(readFileSync(join(dir, 'rounds.json'), 'utf8'))[0] ?? {});
  } catch {
    // 没有走到验证
  }
  if (!checked) return { result: '没有完成', cost, dir, error: outcome.error };
  const has = status => checked.some(c => c.status === status);
  const result = has('failed') || defects.some(d => d.status === 'confirmed') ? '发现' : defects.length === 0 && checked.every(c => c.status === 'passed') ? '全部通过' : '存疑';
  return { result, cost, dir, notes: [...defects.map(d => `${d.id} ${d.status}：${d.reason}。${d.summary}`), ...checked.filter(c => c.status !== 'passed').map(c => `${c.criterionId} ${c.status}：${c.reason}。${c.notes}`)] };
}

const jobs = [];
// 对照每种方式只跑一次。
for (let run = 1; run <= RUNS; run++) for (const c of cases) if (c.mutant || run === 1) for (const mode of MODES) jobs.push({ ...c, mode, run });
const total = jobs.length;
const results = [];
const out = join(import.meta.dirname, '..', 'out/live', `detect-${demo ? 'demo-' : ''}${Date.now()}.json`);
mkdirSync(join(out, '..'), { recursive: true });

async function worker() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const { id, mode, run, mutant } = job;
    let result;
    if (spent >= MAX_USD) result = { result: '跳过', cost: 0 };
    else {
      try {
        result = await runCase(job, mode);
      } catch (error) {
        result = { result: '出错', cost: 0, error: error.stack };
      }
    }
    results.push({ id, mode, run, broken: Boolean(mutant), description: mutant?.description, ...result });
    writeFileSync(out, JSON.stringify({ model: MODEL, spent, results }, null, 2));
    console.log(`[${results.length}/${total}] ${id} ${mode} 第${run}次：${result.result}，${result.cost.toFixed(4)} USD ${(result.notes?.[0] ?? result.error ?? '').replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}
await Promise.all(Array.from({ length: PARALLEL }, worker));

console.log(`\n| 错误 | ${MODES.join(' | ')} |\n|---|${MODES.map(() => '---').join('|')}|`);
for (const { id } of cases) {
  const cell = mode => results.filter(r => r.id === id && r.mode === mode).map(r => r.result).join('、');
  console.log(`| ${id} | ${MODES.map(cell).join(' | ')} |`);
}
for (const mode of MODES) {
  const count = (broken, result) => results.filter(r => r.mode === mode && r.broken === broken && r.result === result).length;
  const list = results.filter(r => r.mode === mode && !['跳过', '出错', '没有完成'].includes(r.result));
  const average = list.reduce((sum, r) => sum + r.cost, 0) / (list.length || 1);
  console.log(`${mode}：有错的代码 发现 ${count(true, '发现')}，存疑 ${count(true, '存疑')}，漏掉 ${count(true, '全部通过')}；正确的代码 误报 ${count(false, '发现')}，存疑 ${count(false, '存疑')}，通过 ${count(false, '全部通过')}；平均 ${average.toFixed(4)} USD`);
}
console.log(`总费用估算 ${spent.toFixed(4)} USD，明细 ${out}`);
