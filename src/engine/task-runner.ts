import { randomUUID } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import type { MastraModelConfig } from '@mastra/core/llm';
import type { ApprovalAnswer, ApprovalRequest } from './approvals.js';
import { BudgetGuard, type BudgetAnswer } from './budget/budget-guard.js';
import type { CrewConfig, Role } from './config/config.js';
import { CrewError } from './errors.js';
import type { EngineEvent, EngineEventBody } from './events.js';
import { CommandRunner } from './execution/command-runner.js';
import { checkResponse, type UserPrompt, type UserResponse } from './prompts.js';
import { buildReport } from './report/build-report.js';
import { renderMarkdown } from './report/render-markdown.js';
import type { PauseRequest, StoredDecision, TaskStore } from './store/task-store.js';
import type { Verdict, VerdictReason } from './verification/conclusion.js';
import { isTestFile } from './verification/test-files.js';
import type { WorkspaceBackend } from './workspace-backend.js';
import { createCrewWorkflow, WORKFLOW_ID, type Workbench } from './workflow/crew-workflow.js';

type MastraStorage = NonNullable<NonNullable<ConstructorParameters<typeof Mastra>[0]>['storage']>;

export interface WorkflowStorage {
  store: MastraStorage;
  close(): Promise<void>;
}

function approvalKey({ role, kind, command, recheckOf }: Omit<ApprovalRequest, 'approvalId'>): string {
  return recheckOf ? `recheck:${recheckOf}` : `${kind}:${role}:${command}`;
}

export type TaskOutcome =
  | { taskId: string; status: 'waiting'; prompt: UserPrompt }
  /** 等用户同意某个操作或提高预算。只在不原地等待时出现，用 store.decide 记下答复后重新推进即可。 */
  | { taskId: string; status: 'paused'; request: PauseRequest }
  /** 进度已保存，可以 resume。有 error 时是模型接口出错，否则是用户中断。 */
  | { taskId: string; status: 'interrupted'; error?: string }
  | { taskId: string; status: 'rejected' }
  | { taskId: string; status: 'completed'; branch: string; commits: number; verdict: Verdict; reason: VerdictReason; reportPath: string }
  | { taskId: string; status: 'failed'; error: string; reportPath?: string };

export interface TaskRunnerOptions {
  resolveModel: (role: Role, model: string) => MastraModelConfig;
  backend: WorkspaceBackend;
  createStorage: (store: TaskStore) => WorkflowStorage;
  /** 去掉文本中的密钥。 */
  redact: (text: string) => string;
  /**
   * 需要用户决定时是否原地等待。命令行为 true；云端为 false，
   * 这样等待期间可以暂停沙箱，工作进程也能去做别的任务。
   */
  waitInPlace: boolean;
  /** 每次调用模型之前的额外检查，抛出可重试的错误会停下并保留进度。 */
  beforeModelCall?: () => Promise<void>;
  onEvent: (event: EngineEvent) => void;
}

/**
 * 推进任务的执行核心，本机和云端共用。
 * 它不关心任务列表、配置从哪里来，也不关心谁在回答问题。
 */
export class TaskRunner {
  /** 等待界面回答的请求。 */
  private readonly pending = new Map<string, (answer: never) => void>();
  private readonly running = new Set<AbortController>();

  constructor(private readonly options: TaskRunnerOptions) {
    // Mastra 默认会上报使用数据，在创建任何 Mastra 对象之前关闭。
    process.env['MASTRA_TELEMETRY_DISABLED'] = '1';
  }

  /** 安全停下：中止模型调用、结束正在运行的命令并保存进度。 */
  interrupt(): void {
    for (const controller of this.running) controller.abort();
  }

  /** 把任务推进到下一个需要用户参与的地方，或者推进到结束。 */
  async advance(store: TaskStore, config: CrewConfig, answer?: { promptId: string; response: UserResponse }): Promise<TaskOutcome> {
    const unlock = store.lock();
    let storage: WorkflowStorage | undefined;
    let closeWorkbench: (() => Promise<void>) | undefined;
    const controller = new AbortController();
    let haltedBy: string | undefined;
    /** 需要用户决定，而且这次运行不原地等待。 */
    let pausedFor: PauseRequest | undefined;
    const pause = (request: PauseRequest) => {
      if (pausedFor) return;
      pausedFor = request;
      store.writePause(request);
      controller.abort();
    };
    this.running.add(controller);
    try {
      const undecided = store.readPause();
      if (undecided) return { taskId: store.id, status: 'paused', request: undecided };
      if (answer) {
        const pending = store.pendingPrompt();
        if (pending?.promptId !== answer.promptId) throw new CrewError('STALE_PROMPT', answer.promptId);
        const problem = checkResponse(pending, answer.response, config.language);
        if (problem) throw new CrewError('INVALID_RESPONSE', problem);
      }
      const emit = this.emitter(store);
      const { workbench, close } = this.prepareWorkbench(store, config, controller.signal, emit, pause);
      closeWorkbench = close;
      const crew = createCrewWorkflow({ store, config, workbench, signal: controller.signal, resolveModel: this.options.resolveModel, emit,
        workspaceId: () => this.options.backend.workspaceId(store),
        takeNotice: () => this.options.backend.takeNotice?.(store),
        beforeModelCall: this.options.beforeModelCall,
        halt: error => {
          haltedBy = this.options.redact(error.detail);
          controller.abort();
        },
        createBudgetGuard: spent =>
          new BudgetGuard({
            read: () => store.readBudget() ?? { limits: config.budget, warned: false },
            write: state => store.writeBudget(state),
            spent,
            onWarning: status => emit({ type: 'budget_warning', status }),
            ask: status => this.ask<BudgetAnswer>(store, { key: 'budget' }, controller.signal, pause, requestId => emit({ type: 'budget_exceeded', requestId, status })),
          }),
      });
      storage = this.options.createStorage(store);
      const workflow = new Mastra({ workflows: { [WORKFLOW_ID]: crew }, storage: storage.store, logger: false }).getWorkflow(WORKFLOW_ID);
      const saved = await workflow.getWorkflowRunById(store.id);
      const run = await workflow.createRun({ runId: store.id });

      const interrupted = new Promise<{ status: 'interrupted' }>(done => {
        controller.signal.addEventListener('abort', () => done({ status: 'interrupted' }), { once: true });
      });
      let result: { status: string; error?: unknown };
      if (!saved) {
        result = await Promise.race([interrupted, run.start({ inputData: {} })]);
      } else if (saved.status === 'suspended') {
        if (!answer) return await this.settle(store, config, 'suspended');
        store.writeTask({ ...store.readTask(), status: 'running', error: undefined });
        result = await Promise.race([interrupted, run.resume({ resumeData: answer })]);
      } else if (saved.status === 'success' || saved.status === 'failed') {
        // 流程已经结束，只是进程在更新任务状态之前退出了。
        result = saved;
      } else {
        store.writeTask({ ...store.readTask(), status: 'running', error: undefined });
        result = await Promise.race([interrupted, run.restart()]);
      }
      if (result.status === 'interrupted') {
        if (pausedFor) return { taskId: store.id, status: 'paused', request: pausedFor };
        if (haltedBy) store.writeTask({ ...store.readTask(), error: haltedBy });
        emit({ type: 'task_interrupted', error: haltedBy });
        return { taskId: store.id, status: 'interrupted', error: haltedBy };
      }
      return await this.settle(store, config, result.status, result.error);
    } finally {
      this.running.delete(controller);
      await closeWorkbench?.();
      await storage?.close();
      await store.flush();
      unlock();
    }
  }

  /** 工作目录和执行环境在第一次用到时才创建，并在这次推进结束时关闭。 */
  private prepareWorkbench(store: TaskStore, config: CrewConfig, signal: AbortSignal, emit: (body: EngineEventBody) => void, pause: (request: PauseRequest) => void) {
    let opened: Promise<Workbench> | undefined;
    const open = async (): Promise<Workbench> => {
      const isNew = !this.options.backend.hasRepository(store);
      const worktree = await this.options.backend.openRepository(store);
      if (isNew) {
        const uncommittedFiles = await this.options.backend.countUncommitted();
        emit({ type: 'worktree_ready', branch: worktree.record.branch, path: worktree.path, uncommittedFiles });
      }
      const { allow, timeoutSeconds } = config.commands;
      const env = await this.options.backend.openEnvironment(store, worktree, config);
      const runner = new CommandRunner({
        env,
        store,
        allowPrefixes: allow,
        language: config.language,
        timeoutMs: timeoutSeconds * 1000,
        signal,
        currentCommit: () => worktree.head(),
        temporaryFiles: async () => (await worktree.untrackedFiles()).filter(path => !isTestFile(path)),
        requestApproval: request =>
          this.ask<ApprovalAnswer>(store, { key: approvalKey(request), approval: request }, signal, pause, approvalId => emit({ type: 'approval_requested', request: { approvalId, ...request } })),
        emit,
        redact: this.options.redact,
      });
      return { worktree, env, runner };
    };
    return {
      workbench: () => (opened ??= open()),
      close: async () => {
        // 创建失败时错误已经由流程报告过，这里不用再抛一次。
        const bench = await opened?.catch(() => undefined);
        await bench?.env.close();
      },
    };
  }

  /**
   * 请用户决定。用户在引擎没有运行时做出的决定优先使用。
   * 原地等待时，中断会放弃等待；不原地等待时，保存进度并结束这次运行，由调用方在用户答复后重新推进。
   */
  private ask<T extends StoredDecision['answer']>(store: TaskStore, subject: Omit<PauseRequest, 'requestId'>, signal: AbortSignal, pause: (request: PauseRequest) => void, request: (id: string) => void): Promise<T> {
    const decided = store.takeDecision(subject.key);
    if (decided) return Promise.resolve(decided as T);
    const id = randomUUID();
    if (!this.options.waitInPlace) {
      signal.throwIfAborted();
      request(id);
      pause({ requestId: id, ...subject });
      return new Promise(() => {});
    }
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      const onAbort = () => {
        this.pending.delete(id);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, answer => {
        signal.removeEventListener('abort', onAbort);
        resolve(answer);
      });
      request(id);
    });
  }

  answer(id: string, answer: ApprovalAnswer | BudgetAnswer): void {
    const settle = this.pending.get(id);
    if (!settle) throw new CrewError('APPROVAL_NOT_FOUND', id);
    this.pending.delete(id);
    settle(answer as never);
  }

  private async settle(store: TaskStore, config: CrewConfig, workflowStatus: string, error?: unknown): Promise<TaskOutcome> {
    const { error: _previous, ...task } = store.readTask();
    const emit = this.emitter(store);
    if (workflowStatus === 'suspended') {
      const prompt = store.pendingPrompt();
      if (!prompt) throw new CrewError('STORE_CORRUPT', store.dir);
      store.writeTask({ ...task, status: 'waiting' });
      emit({ type: 'waiting_for_user', prompt });
      return { taskId: store.id, status: 'waiting', prompt };
    }
    if (workflowStatus === 'success') {
      const rejected = [store.readGate('requirements'), store.readGate('design')].some(g => g.decision === 'rejected');
      if (rejected) {
        // 目录可能在上次退出前已经移除。
        if (this.options.backend.hasFiles(store)) await (await this.options.backend.openRepository(store)).removeIfUnused();
        await this.options.backend.release(store);
        store.writeTask({ ...task, status: 'rejected' });
        emit({ type: 'task_finished', status: 'rejected' });
        return { taskId: store.id, status: 'rejected' };
      }
      const worktree = await this.options.backend.openRepository(store);
      const report = await buildReport({ store, worktree, config });
      const reportPath = store.writeReport(report, renderMarkdown(report, config.language));
      store.writeTask({ ...task, status: 'completed' });
      emit({ type: 'task_finished', status: 'completed', reportPath });
      const commits = (await worktree.commits()).length;
      await this.options.backend.release(store);
      const { verdict, reason } = report.conclusion;
      return { taskId: store.id, status: 'completed', branch: worktree.record.branch, commits, verdict, reason, reportPath };
    }
    const message = this.options.redact(errorMessage(error) ?? `workflow ${workflowStatus}`);
    const reportPath = await this.reportFailure(store, config, message);
    await this.options.backend.release(store);
    store.writeTask({ ...task, status: 'failed', error: message });
    emit({ type: 'task_finished', status: 'failed', error: message, reportPath });
    return { taskId: store.id, status: 'failed', error: message, reportPath };
  }

  /** 中途失败也要如实报告做到了哪一步。报告本身出错时不能掩盖原来的错误。 */
  private async reportFailure(store: TaskStore, config: CrewConfig, error: string): Promise<string | undefined> {
    if (!this.options.backend.hasRepository(store)) return undefined;
    try {
      const report = await buildReport({ store, worktree: await this.options.backend.openRepository(store), config, error });
      return store.writeReport(report, renderMarkdown(report, config.language));
    } catch {
      return undefined;
    }
  }

  /** 事件先保存，再通知界面。 */
  emitter(store: TaskStore): (body: EngineEventBody) => void {
    return body => {
      const event = { taskId: store.id, at: new Date().toISOString(), ...body };
      store.appendEvent(event);
      this.options.onEvent(event);
    };
  }
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return typeof error === 'string' ? error : undefined;
}
