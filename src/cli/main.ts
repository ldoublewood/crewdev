#!/usr/bin/env node
import * as p from '@clack/prompts';
import { CrewError, Engine, type EngineEvent, type TaskOutcome } from '../engine/index.js';
import { askUser } from './ask-user.js';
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
      console.log(m.demoNotice);
      return 0;
    }
    m = messagesFor(engine.config().language);
    if (command === 'status' && rest.length === 0) return showStatus(engine, m);
    if (command === 'run' && rest.length > 0) {
      p.log.info(m.demoNotice);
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
  let taskId = '';
  let tokens = 0;
  engine.subscribe(event => {
    taskId = event.taskId;
    if (event.type === 'usage') tokens = event.totalTokens;
    showEvent(event, tokens, m);
  });
  // 直接退出即可：每个状态变化都已落盘，恢复时与进程崩溃走同一条路径。
  process.once('SIGINT', () => {
    if (taskId) p.log.warn(m.paused(taskId));
    process.exit(130);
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
  if (outcome.status === 'failed') {
    p.log.error(clean(m.failed(outcome.error)));
    return 1;
  }
  if (outcome.status === 'rejected') {
    p.log.warn(m.rejected);
    return 0;
  }
  p.log.success(m.completed);
  p.log.warn(m.nothingVerified);
  return 0;
}

function showEvent(event: EngineEvent, tokens: number, m: Messages): void {
  switch (event.type) {
    case 'task_created':
      return p.log.info(m.taskCreated(event.taskId));
    case 'role_started':
      return p.log.step(m.working(m.roles[event.role], event.model));
    case 'role_retry':
      return p.log.warn(clean(m.retry(m.roles[event.role], event.attempt, event.reason)));
    case 'document_saved':
      return p.log.message(m.saved(m.documents[event.name], event.path));
    case 'role_finished':
      return p.log.message(m.tokens(tokens));
  }
}

function showStatus(engine: Engine, m: Messages): number {
  const tasks = engine.listTasks();
  if (tasks.length === 0) console.log(m.noTasks);
  for (const task of tasks) {
    console.log(`${task.id}  ${m.statuses[task.status]}  ${m.tokens(task.tokens)}  ${clean(task.request).slice(0, 60)}`);
    if (task.error) console.log(`  ${clean(task.error)}`);
  }
  return 0;
}

process.exitCode = await main(process.argv.slice(2));
