#!/usr/bin/env node
import * as p from '@clack/prompts';
import { CrewError, Engine, type ApprovalRequest, type BudgetStatus, type CrewConfig, type EngineEvent, type TaskOutcome } from '../engine/index.js';
import { askApproval, askBudget, askClean, askUser } from './ask-user.js';
import { messagesFor, type Messages } from './messages.js';
import { stripControls } from './text.js';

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
    if (command === 'clean' && rest.length === 1 && rest[0] === '--cache') return await cleanCache(engine, m);
    if (command === 'clean' && rest.length === 1) return await clean(engine, rest[0]!, m);
    if (command === 'report' && rest.length === 1) {
      process.stdout.write(engine.report(rest[0]!));
      return 0;
    }
    if (command === 'run') {
      // 默认就是精简模式，--lite 仍然可用。
      const flag = rest[0] === '--full' || rest[0] === '--lite' ? rest[0] : undefined;
      const words = flag ? rest.slice(1) : rest;
      // 写错的选项不能当成需求发给模型。
      if (words.length > 0 && !words[0]!.startsWith('--')) return await drive(engine, m, () => engine.start(words.join(' '), flag === '--full' ? 'full' : 'lite'));
    }
    if (command === 'resume' && rest.length === 1) return await drive(engine, m, () => engine.resume(rest[0]!));
    console.error(m.usage);
    return 2;
  } catch (error) {
    if (error instanceof CrewError) {
      console.error(stripControls(error.detail ? `${m.errors[error.code]}：${error.detail}` : m.errors[error.code]));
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
  const unpriced = engine.unpricedModels();
  if (config.budget.maxCost !== null && unpriced.length > 0) p.log.warn(m.noPrice(unpriced.join('、')));
  engine.subscribe(event => {
    showEvent(event, config, m);
    if (event.type === 'approval_requested') void answerApproval(engine, event.request, m);
    if (event.type === 'budget_exceeded') void answerBudget(engine, event.requestId, event.status, m);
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
      if (outcome.error) p.log.error(stripControls(m.modelError(outcome.error)));
      p.log.warn(m.paused(outcome.taskId));
      if (outcome.error) return 1;
      return process.stdin.isTTY ? 130 : 3;
    case 'failed':
      p.log.error(stripControls(m.failed(outcome.error)));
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

async function answerBudget(engine: Engine, requestId: string, status: BudgetStatus, m: Messages): Promise<void> {
  if (!process.stdin.isTTY) {
    p.log.warn(m.budgetNoTerminal);
    return engine.interrupt();
  }
  const answer = await askBudget(status, m);
  if (answer) engine.answerBudget(requestId, answer);
  else engine.interrupt();
}

async function clean(engine: Engine, taskId: string, m: Messages): Promise<number> {
  const plan = await engine.inspectWorkFiles(taskId);
  p.log.warn(m.cleanPlan(plan.path));
  if (plan.branch) p.log.info(m.cleanKeeps(plan.branch));
  if (plan.unfinished) p.log.warn(m.cleanUnfinished);
  if (plan.uncommitted) p.log.warn(m.cleanUncommitted);
  if (!process.stdin.isTTY) {
    p.log.warn(m.needsTerminal);
    return 3;
  }
  if (!(await askClean(m))) {
    p.log.info(m.cleanCancelled);
    return 0;
  }
  const { backupRef } = await engine.clean(taskId);
  if (backupRef) p.log.info(m.backup(backupRef));
  p.log.success(m.cleaned);
  return 0;
}

async function cleanCache(engine: Engine, m: Messages): Promise<number> {
  p.log.warn(m.cleanCachePlan(engine.cacheDir));
  if (!process.stdin.isTTY) {
    p.log.warn(m.needsTerminal);
    return 3;
  }
  if (await askClean(m)) {
    engine.cleanCache();
    p.log.success(m.cleaned);
  } else p.log.info(m.cleanCancelled);
  return 0;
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
      return p.log.warn(stripControls(m.retry(m.roles[event.role], event.attempt, event.reason)));
    case 'step_started':
      return p.log.step(stripControls(m.step(event.step, event.title, event.index, event.total)));
    case 'step_committed':
      return p.log.success(m.committed(event.step, event.commit));
    case 'file_changed':
      return p.log.message(stripControls(m.fileChanged(event.path)));
    case 'changes_set_aside':
      return p.log.warn(`${m.setAside[event.reason]}：${event.ref}`);
    case 'rework_started':
      return p.log.warn(m.rework(event.round, event.maxRounds, event.criteria.join('、')));
    case 'recheck_started':
      return p.log.step(m.recheck);
    case 'review_finished':
      return p.log.info(m.reviewed(event.passed, event.failed, event.unverified, event.disputed, event.defects));
    case 'budget_warning':
    case 'budget_exceeded': {
      const { tokens, cost, limits } = event.status;
      const max = limits.maxCost === null ? m.unlimited : formatCost(limits.maxCost, config, m);
      return p.log.warn(`${event.type === 'budget_warning' ? m.budgetWarning : m.budgetExceeded}\n${m.spent(tokens, limits.maxTokens, formatCost(cost, config, m), max)}`);
    }
    case 'command_started':
      return p.log.message(stripControls(m.commandStarted(event.command)));
    case 'command_finished':
      return p.log.message(m.commandFinished(event.commandId, event.exitCode, (event.durationMs / 1000).toFixed(1)));
    case 'command_blocked':
      return p.log.warn(stripControls(m.commandBlocked(event.command, event.reasons.join('；'))));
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
    console.log(`${task.id}  ${task.cleaned && (task.status === 'waiting' || task.status === 'interrupted') ? m.cleanedUnfinished : m.statuses[task.status]}  ${m.used(task.tokens, formatCost(task.cost, config, m))}  ${stripControls(task.request).slice(0, 60)}`);
    const details = [m.modes[task.mode], task.role && m.progress(m.roles[task.role], task.completedTasks, task.reworks), task.branch, task.cleaned && m.cleanedMark];
    console.log(`  ${details.filter(Boolean).join('  ')}`);
    if (task.error) console.log(`  ${stripControls(task.error)}`);
  }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
