// 在需要安装依赖的真实仓库里走一遍完整流程。不调用模型、不花钱，但会联网下载依赖，只能手动运行：
//   corepack pnpm build && node test-live/dependencies.mjs <仓库目录> -- "命令1" "命令2" ...
// 同一个仓库连续跑两个任务，对比第二次安装是否用上了共用缓存。
// 模型由脚本扮演：工程师依次执行这些命令并写一个文件，测试员执行最后一条命令作为证据。确认请求全部同意。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { Engine } from '../out/dist/engine/index.js';
import { toolCallStream } from '../out/dist/engine/models/demo-model.js';

const [source, ...rest] = process.argv.slice(2);
const commands = rest.slice(rest.indexOf('--') + 1);
if (!source || commands.length === 0) {
  console.error('用法：node test-live/dependencies.mjs <仓库目录> -- "命令1" "命令2" ...');
  process.exit(2);
}
const base = mkdtempSync(join(tmpdir(), 'crew-deps-'));
const repo = join(base, 'repo');
execFileSync('git', ['clone', '-q', '--no-hardlinks', resolve(source), repo]);

const run = command => ({ tool: 'run_command', input: { command } });
const criterion = { id: 'AC-1', description: '测试通过' };
const evidence = `cmd-${String(commands.length + 1).padStart(3, '0')}`;
const createScripts = () => ({
  productManager: [{ tool: 'submit_requirements', input: { goal: '演练', scope: ['演练'], outOfScope: [], acceptanceCriteria: [criterion] } }],
  engineer: [...commands.map(run), { tool: 'mastra_workspace_write_file', input: { path: 'DRILL.md', content: '演练\n', overwrite: true } }, { tool: 'submit_task', input: { summary: '演练' } }],
  tester: [run(commands.at(-1)), { tool: 'submit_verification', input: { results: [{ criterionId: 'AC-1', status: 'passed', evidence: [evidence], notes: '' }] } }],
});
let scripts;
// 测试失败时第一次提交会被提醒，再提交一次如实说明即可。
const fallback = { tool: 'submit_verification', input: { results: [{ criterionId: 'AC-1', status: 'unverified', evidence: [], notes: '命令没有成功' }] } };
const engine = await Engine.open({
  cwd: repo,
  homeDir: join(base, 'home'),
  resolveModel: role => new MastraLanguageModelV2Mock({ doStream: async () => toolCallStream(scripts[role].shift() ?? fallback) }),
});
engine.init();
engine.subscribe(event => {
  if (event.type === 'approval_requested') {
    console.log(`  需要确认：${event.request.command}（${event.request.reasons.join('；')}）`);
    queueMicrotask(() => engine.answerApproval(event.request.approvalId, { decision: 'once' }));
  } else if (event.type === 'review_finished') engine.interrupt();
  else if (event.type === 'environment_ready') console.log(`隔离：${event.isolation}`);
});
for (const round of [1, 2]) {
  console.log(`\n== 第 ${round} 个任务`);
  scripts = createScripts();
  let outcome = await engine.start('演练');
  while (outcome.status === 'waiting') outcome = await engine.respond(outcome.taskId, outcome.prompt.promptId, { action: 'approve' });
  
  const { dir, branch } = engine.listTasks()[0];
  for (const line of readFileSync(join(dir, 'commands.jsonl'), 'utf8').trim().split('\n')) {
    const c = JSON.parse(line);
    const who = c.recheckOf ? '程序复核' : c.role === 'tester' ? '测试员' : '工程师';
    console.log(`${c.id} ${who} ${c.outcome} 退出码 ${c.exitCode ?? '-'} ${((c.durationMs ?? 0) / 1000).toFixed(1)} 秒：${c.command}`);
    if (c.exitCode !== 0) console.log(`    ${`${c.stdout ?? ''}\n${c.stderr ?? ''}`.trim().split('\n').slice(-12).join('\n    ')}`);
  }
  console.log('提交的文件：', execFileSync('git', ['diff', '--stat', 'HEAD', branch], { cwd: repo, encoding: 'utf8' }).trim());
  console.log('用户工作区：', execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf8' }).trim());
  console.log('核对：', JSON.stringify(JSON.parse(readFileSync(join(dir, 'rounds.json'), 'utf8'))[0]?.checked?.map(c => [c.status, c.reason])));
  console.log('目录：', dir);
}
