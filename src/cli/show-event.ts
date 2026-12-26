import * as p from '@clack/prompts';
import type { CrewConfig, EngineEvent } from '../engine/index.js';
import type { Messages } from './messages.js';
import { stripControls } from './text.js';

/** 显示费用只需要币种。云端任务没有本机配置，也能使用。 */
type Pricing = { pricing: Pick<CrewConfig['pricing'], 'currency'> };

export function formatCost(cost: number | undefined, config: Pricing, m: Messages): string {
  return cost === undefined ? m.unknownCost : `${cost.toFixed(4)} ${config.pricing.currency}`;
}

export function showEvent(event: EngineEvent, config: Pricing, m: Messages): void {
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
