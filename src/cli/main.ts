#!/usr/bin/env node
import * as p from '@clack/prompts';
import { CrewError, Engine, type ApprovalRequest, type CrewConfig, type EngineEvent, type TaskOutcome } from '../engine/index.js';
import { askApproval, askUser } from './ask-user.js';
import { messagesFor, type Messages } from './messages.js';
import { clean } from './text.js';

async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  let m = messagesFor('zh');
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(m.usage);
    return command ? 0 : 2;
  }
  try {
    const engine = await Engine.open({ cwd: process.cwd() });
    if (command === 'init' && rest.length === 0) {
      console.log(m.configCreated(engine.init()));
      console.log(m.notSandbox);
      return 0;
    }
    m = messagesFor(engine.config().language);
    if (command === 'status' && rest.length === 0) return showStatus(engine, m);
    if (command === 'report' && rest.length === 1) {
      process.stdout.write(engine.report(rest[0]!));
      return 0;
    }
    if (command === 'run' && rest.length > 0) {
      return await drive(engine, m, () => engine.start(rest.join(' ')));
    }
    if (command === 'resume' && rest.length === 1) return await drive(engine, m, () => engine.resume(rest[0]!));
    console.error(m.usage);
    return 2;
  } catch (error) {
    if (error instanceof CrewError) {
      console.error(clean(error.detail ? `${m.errors[error.code]}：${error.detail}` : m.errors[error.code]));
    } else {
      console.error(m.unexpected, error);
    }
    return 1;
  }
}

/** 推进任务，遇到问题就问用户，直到任务结束或用户离开。 */
async function drive(engine: Engine, m: Messages, begin: () => Promise<TaskOutcome>): Promise<number> {
  const config = engine.config();
  showModelNotices(config, m);
  engine.subscribe(event => {
    showEvent(event, config, m);
    if (event.type === 'approval_requested') void answerApproval(engine, event.request, m);
  });
  let stopping = false;
  process.on('SIGINT', () => {
    // 第一次安全停下；如果停不下来，再按一次直接退出，进度同样已经落盘。
    if (stopping) process.exit(130);
    stopping = true;
    engine.interrupt();
  });

  let outcome = await begin();
  while (outcome.status === 'waiting') {
    if (!process.stdin.isTTY) {
      p.log.warn(m.needsTerminal);
      p.log.info(m.paused(outcome.taskId));
      return 3;
    }
    const response = await askUser(outcome.prompt, m);
    if (!response) {
      p.log.warn(m.paused(outcome.taskId));
      return 130;
    }
    outcome = await engine.respond(outcome.taskId, outcome.prompt.promptId, response);
  }
  switch (outcome.status) {
    case 'interrupted':
      p.log.warn(m.paused(outcome.taskId));
      return process.stdin.isTTY ? 130 : 3;
    case 'failed':
      p.log.error(clean(m.failed(outcome.error)));
      if (outcome.reportPath) p.log.info(m.reportSaved(outcome.reportPath, outcome.taskId));
      return 1;
    case 'rejected':
      p.log.warn(m.rejected);
      return 0;
    case 'completed':
      p.log.success(m.completed(outcome.branch, outcome.commits));
      showVerdict(outcome, m);
      return 0;
  }
}

/** 引擎逐条执行命令，所以同一时间最多只有一个确认请求来自命令；删除文件的请求可能并行，排队处理。 */
let approvalQueue: Promise<void> = Promise.resolve();
function answerApproval(engine: Engine, request: ApprovalRequest, m: Messages): Promise<void> {
  approvalQueue = approvalQueue.then(async () => {
    if (!process.stdin.isTTY) {
      p.log.warn(m.approvalNoTerminal);
      return engine.interrupt();
    }
    const answer = await askApproval(request, m);
    if (answer) engine.answerApproval(request.approvalId, answer);
    else engine.interrupt();
  });
  return approvalQueue;
}

function showVerdict({ verdict, reason, reportPath, taskId }: Extract<TaskOutcome, { status: 'completed' }>, m: Messages): void {
  const text = `${m.verdicts[verdict]}（${m.verdictReasons[reason]}）`;
  if (verdict === 'merge') p.log.success(text);
  else if (verdict === 'review') p.log.warn(text);
  else p.log.error(text);
  p.log.info(m.reportSaved(reportPath, taskId));
}

function showModelNotices(config: CrewConfig, m: Messages): void {
  const models = Object.values(config.roles).map(r => r.model);
  if (models.some(model => model.startsWith('demo/'))) p.log.info(m.demoNotice);
  const provider = (model: string) => model.split('/')[0];
  const { engineer, tester } = config.roles;
  if (!engineer.model.startsWith('demo/') && provider(engineer.model) === provider(tester.model)) p.log.info(m.sameProvider);
}

function formatCost(cost: number | undefined, config: CrewConfig, m: Messages): string {
  return cost === undefined ? m.unknownCost : `${cost.toFixed(4)} ${config.pricing.currency}`;
}

function showEvent(event: EngineEvent, config: CrewConfig, m: Messages): void {
  switch (event.type) {
    case 'task_created':
      return p.log.info(m.taskCreated(event.taskId));
    case 'worktree_ready':
      p.log.message(m.worktree(event.branch, event.path));
      if (event.uncommittedFiles > 0) p.log.warn(m.uncommitted(event.uncommittedFiles));
      return;
    case 'environment_ready':
      return event.isolation === 'none' ? p.log.warn(m.notIsolated) : p.log.info(m.isolated(event.isolation));
    case 'role_started':
      return p.log.step(m.working(m.roles[event.role], event.model));
    case 'role_retry':
      return p.log.warn(clean(m.retry(m.roles[event.role], event.attempt, event.reason)));
    case 'step_started':
      return p.log.step(clean(m.step(event.step, event.title, event.index, event.total)));
    case 'step_committed':
      return p.log.success(m.committed(event.step, event.commit));
    case 'file_changed':
      return p.log.message(clean(m.fileChanged(event.path)));
    case 'changes_set_aside':
      return p.log.warn(`${m.setAside[event.reason]}：${event.ref}`);
    case 'rework_started':
      return p.log.warn(m.rework(event.round, event.maxRounds, event.criteria.join('、')));
    case 'recheck_started':
      return p.log.step(m.recheck);
    case 'review_finished':
      return p.log.info(m.reviewed(event.passed, event.failed, event.unverified));
    case 'command_started':
      return p.log.message(clean(m.commandStarted(event.command)));
    case 'command_finished':
      return p.log.message(m.commandFinished(event.commandId, event.exitCode, (event.durationMs / 1000).toFixed(1)));
    case 'command_blocked':
      return p.log.warn(clean(m.commandBlocked(event.command, event.reasons.join('；'))));
    case 'document_saved':
      return p.log.message(m.saved(m.documents[event.name], event.path));
    case 'usage':
      return p.log.message(m.used(event.totalTokens, formatCost(event.totalCost, config, m)));
  }
}

function showStatus(engine: Engine, m: Messages): number {
  const config = engine.config();
  const tasks = engine.listTasks();
  if (tasks.length === 0) console.log(m.noTasks);
  for (const task of tasks) {
    console.log(`${task.id}  ${m.statuses[task.status]}  ${m.used(task.tokens, formatCost(task.cost, config, m))}  ${clean(task.request).slice(0, 60)}`);
    if (task.error) console.log(`  ${clean(task.error)}`);
  }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
