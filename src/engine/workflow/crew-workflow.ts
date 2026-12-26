import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { MastraModelConfig } from '@mastra/core/llm';
import { z } from 'zod';
import type { CrewConfig, Role } from '../config/config.js';
import {
  designSchemaFor,
  MAX_QUESTIONS,
  questionsSchema,
  requirementsSchema,
  reworkResultSchemaFor,
  taskResultSchema,
  verificationSchemaFor,
  type Design,
  type Dispute,
  type Requirements,
  type TaskResult,
  type Verification,
} from '../documents/schemas.js';
import type { DocumentName, EngineEventBody } from '../events.js';
import { userResponseSchema, type GatePhase, type UserPrompt, type UserResponse } from '../prompts.js';
import { runRole, type Deliverable, type RunRoleOptions } from '../roles/run-role.js';
import type { CheckedCriterion, CompletedTask, GateState, TaskStore, VerificationRound } from '../store/task-store.js';
import { sayIn } from '../language.js';
import type { BudgetGuard } from '../budget/budget-guard.js';
import { CrewError, type CrewErrorCode } from '../errors.js';
import { costOf, type ModelUsage } from '../budget/pricing.js';
import type { CommandRunner } from '../execution/command-runner.js';
import type { ExecutionEnvironment } from '../execution/environment.js';
import { describeFiles } from '../git/repository.js';
import type { TaskRepository } from '../git/task-repository.js';
import { carryOut, createCommandTool, createDeleteTool, createRoleWorkspace, createTesterWorkspace } from '../roles/role-tools.js';
import { checkClaims, findFailedEvidence } from '../verification/check-claims.js';
import { isTestFile } from '../verification/test-files.js';

export const WORKFLOW_ID = 'crew';

export interface WorkflowContext {
  store: TaskStore;
  config: CrewConfig;
  /** 任务的工作目录和执行环境，第一次用到时才创建。 */
  workbench: () => Promise<Workbench>;
  /** 当前工作内容的编号，用来判断保存的对话是否还能接着用。 */
  workspaceId: () => string;
  /** 环境重建过时返回给模型的说明，只返回一次。 */
  takeNotice: () => string | undefined;
  signal: AbortSignal;
  /** 遇到可以稍后重试的错误时调用：停下来并保留进度。 */
  halt: (error: CrewError) => void;
  /** 每次调用模型之前、之前的用量已经保存之后执行，抛错则停下。 */
  beforeModelCall?: () => Promise<void>;
  /** 建立预算检查，参数返回当前累计用量。 */
  createBudgetGuard: (spent: () => { tokens: number; cost: number | undefined }) => BudgetGuard;
  resolveModel: (role: Role, model: string) => MastraModelConfig;
  emit: (event: EngineEventBody) => void;
}

type Failure = Pick<CheckedCriterion, 'criterionId' | 'reason' | 'notes' | 'evidence'>;

/** 需要工程师处理的问题：失败的标准，以及程序已经复现的缺陷。 */
export function failuresOf({ checked = [], defects = [] }: VerificationRound): Failure[] {
  return [
    ...checked.filter(c => c.status === 'failed'),
    ...defects.filter(d => d.status === 'confirmed').map(d => ({ criterionId: d.id, reason: d.reason, notes: `${d.summary}（${d.file}:${d.line}）`, evidence: d.evidence })),
  ];
}

export interface Workbench {
  worktree: TaskRepository;
  env: ExecutionEnvironment;
  runner: CommandRunner;
}

/** 交给测试员的代码差异上限，超出部分让它自己读文件。 */
const MAX_DIFF_CHARS = 60_000;
/** 交给工程师的每段失败输出的上限。 */
const MAX_FAILURE_OUTPUT = 4000;
/** 一次新增的文件超过这个数量，多半是误把依赖或缓存算了进来。 */
const MANY_NEW_FILES = 100;
/** 最多返工次数。 */
const MAX_REWORK = 3;

/** 不是任务本身的问题，处理好之后可以从原处继续。 */
const RETRYABLE: readonly string[] = ['MODEL_ERROR', 'API_KEY_MISSING', 'ENVIRONMENT_ERROR', 'QUOTA_EXHAUSTED'] satisfies CrewErrorCode[];

/** 步骤之间不传内容，交接文档一律从任务目录读取。 */
const nothing = z.object({});
const resumeSchema = z.object({ promptId: z.string(), response: userResponseSchema });
const suspendSchema = z.object({ promptId: z.string() });

/** 流程顺序固定写在这里，任何 agent 都不能改变它。 */
export function createCrewWorkflow(ctx: WorkflowContext) {
  const { store } = ctx;
  const { mode } = store.readTask();
  let { tokens, cost: totalCost } = store.totals();
  const budget = ctx.createBudgetGuard(() => ({ tokens, cost: totalCost }));
  const recordUsage = (role: Role, usage: ModelUsage) => {
    const { model } = ctx.config.roles[role];
    const cost = costOf(model, usage, ctx.config.pricing);
    tokens += usage.inputTokens + usage.outputTokens;
    totalCost = totalCost === undefined || cost === undefined ? undefined : totalCost + cost;
    ctx.emit({ type: 'usage', role, model, ...usage, cost, totalTokens: tokens, totalCost });
  };

  /** 某项工作之前保存的对话。工作目录或沙箱已经换过时不能再用。 */
  const savedProgress = (key: string) => {
    const saved = store.readCheckpoint();
    return saved?.key === key && saved.workspace === ctx.workspaceId() ? saved : undefined;
  };

  /** 用户在暂停期间答复过的操作由程序直接完成，再把结果告诉模型，不必让它重新请求一次。 */
  const resumeWork = async (role: Role, key: string) => {
    let saved = savedProgress(key);
    if (!saved) return undefined;
    const add = (content: string) => {
      saved = { ...saved!, messages: [...saved!.messages, { role: 'user', content }] };
      store.writeCheckpoint(saved);
    };
    const notice = ctx.takeNotice();
    if (notice) add(notice);
    const decided = store.readDecisions().find(d => d.approval?.role === role && !d.approval.recheckOf);
    if (!decided) return saved;
    const { runner, env } = await ctx.workbench();
    const request = decided.approval!;
    const result = await carryOut(request, runner, env);
    store.takeDecision(decided.key); // 规则变化后可能不再需要确认，这时决定还留着
    add(`你刚才请求的操作需要用户决定，现在已有结果，不用再请求一次。\n操作：${request.command}\n${result}\n\n同一轮里你调用的其他工具可能已经生效，需要时先查看文件再继续。`);
    return saved;
  };

  const run = async <D extends Record<string, Deliverable<unknown>>>(role: Role, work: string, input: unknown, deliverables: D, access: Pick<RunRoleOptions<D>, 'workspace' | 'tools'>) => {
    const modelName = ctx.config.roles[role].model;
    const model = ctx.resolveModel(role, modelName);
    return runRole({ role, mode, model, modelName, language: ctx.config.language, input, deliverables, emit: ctx.emit, recordUsage, signal: ctx.signal,
      resumeFrom: await resumeWork(role, `${role}:${work}`),
      saveProgress: progress => store.writeCheckpoint({ key: `${role}:${work}`, workspace: ctx.workspaceId(), ...progress }),
      beforeModelCall: async () => {
        await store.flush();
        await ctx.beforeModelCall?.();
        await budget.check();
      },
      ...access,
    });
  };
  const save = (name: DocumentName, document: unknown) => {
    ctx.emit({ type: 'document_saved', name, path: store.writeDocument(name, document) });
  };
  const readRequirements = () => store.readDocument('requirements', requirementsSchema);
  /** 交给工程师和测试员的设计。精简模式的设计文档只是程序生成的占位，不必给模型看。 */
  const designInput = (design: Design) => (mode === 'lite' ? {} : { design });
  const readDesign = () => store.readDocument('design', designSchemaFor(readRequirements()));

  /**
   * 带人工确认的步骤。每次状态变化都先写入任务目录，所以步骤被打断后从头重跑也是安全的：
   * 已经生成的文档不会重新生成，已经给过的回答也不会丢失或重复生效。
   */
  const gateStep = (phase: GatePhase, produce: (gate: GateState, promptId: string) => Promise<UserPrompt>) =>
    createStep({
      id: phase,
      inputSchema: nothing,
      outputSchema: nothing,
      resumeSchema,
      suspendSchema,
      execute: ({ resumeData, suspend, bail }) => interruptible(async () => {
        let gate = store.readGate(phase);
        if (resumeData && gate.pending?.promptId === resumeData.promptId) {
          const { pending } = gate;
          gate = applyResponse(gate, pending, resumeData.response);
          if (gate.decision === 'approved' && resumeData.response.action === 'approve') {
            const edited = resumeData.response.document;
            // 先保存用户改过的文档，再记录“已同意”，顺序不能反。
            if (edited !== undefined) save(phase, phase === 'requirements' ? requirementsSchema.parse(edited) : designSchemaFor(readRequirements()).parse(edited));
          }
          store.writeGate(phase, gate);
        }
        if (gate.decision === 'approved') return {};
        if (gate.decision === 'rejected') return bail({});
        if (!gate.pending) {
          const pending = await produce(gate, `${phase}-${gate.dialogue.length + 1}`);
          if (pending.kind !== 'questions') save(phase, pending.document);
          gate = { ...gate, pending };
          store.writeGate(phase, gate);
        }
        return suspend({ promptId: gate.pending!.promptId });
      }),
    });

  /**
   * 用户中断时让步骤停在原地，既不成功也不失败。这样 Mastra 保存的状态仍是“运行中”，
   * 恢复时就和进程崩溃一样，从这一步重新开始。
   */
  const interruptible = async <R>(work: () => Promise<R>): Promise<R> => {
    try {
      const result = await work();
      if (!ctx.signal.aborted) return result;
    } catch (error) {
      if (error instanceof CrewError && RETRYABLE.includes(error.code) && !ctx.signal.aborted) ctx.halt(error);
      if (!ctx.signal.aborted) throw error;
    }
    return new Promise<R>(() => {});
  };
  const readOnly = (env: ExecutionEnvironment) => ({ workspace: createRoleWorkspace(env, 'read') });
  const setAside = async (worktree: TaskRepository, reason: 'interrupted' | 'tester') => {
    const ref = await worktree.setAside();
    if (ref) ctx.emit({ type: 'changes_set_aside', reason, ref });
  };

  const requirements = gateStep('requirements', async (gate, promptId) => {
    const submit = { tool: 'submit_requirements', description: '提交需求文档', schema: requirementsSchema };
    const ask = { tool: 'ask_user', description: `向用户提问，最多 ${MAX_QUESTIONS} 个，只有一次机会`, schema: questionsSchema };
    const { worktree, env } = await ctx.workbench();
    const input = { request: store.readTask().request, repository: describeFiles(await worktree.files()), dialogue: gate.dialogue };
    // 整个任务只允许提问一轮，之后不再提供提问工具。
    if (gate.dialogue.length > 0) {
      const { value } = await run('productManager', promptId, input, { document: submit }, readOnly(env));
      return { promptId, kind: 'confirm-requirements', document: value };
    }
    const result = await run('productManager', promptId, input, { document: submit, questions: ask }, readOnly(env));
    return result.kind === 'questions'
      ? { promptId, kind: 'questions', questions: result.value.questions }
      : { promptId, kind: 'confirm-requirements', document: result.value };
  });

  /**
   * 精简模式没有架构师。由程序生成只含一个任务的设计文档并直接通过，
   * 后面的实现、验证、返工和报告就能使用完全相同的流程。
   */
  const skipDesign = createStep({
    id: 'design',
    inputSchema: nothing,
    outputSchema: nothing,
    execute: () => interruptible(async () => {
      const { goal, scope, acceptanceCriteria } = readRequirements();
      const document: Design = {
        approach: sayIn(ctx.config.language)('精简模式：没有架构设计，由工程师直接实现', 'Lite mode: no architecture design, implemented directly by the engineer'),
        files: [],
        tasks: [{ id: 'T-1', title: goal, description: scope.join('\n'), criteria: acceptanceCriteria.map(c => c.id) }],
        risks: [],
      };
      store.writeDocument('design', document);
      store.writeGate('design', { dialogue: [], decision: 'approved' });
      return {};
    }),
  });

  const design = gateStep('design', async (gate, promptId) => {
    const confirmed = readRequirements();
    const { worktree, env } = await ctx.workbench();
    const { value } = await run(
      'architect',
      promptId,
      { requirements: confirmed, repository: describeFiles(await worktree.files()), dialogue: gate.dialogue },
      { document: { tool: 'submit_design', description: '提交设计文档', schema: designSchemaFor(confirmed) } },
      readOnly(env),
    );
    return { promptId, kind: 'confirm-design', document: value, requirements: confirmed };
  });

  const noChanges = '没有任何文件改动。如果确实不需要改动，请设置 noChangesNeeded 并说明原因。';
  /** 新文件过多时提醒一次；工程师确认无误后再次提交即可通过。 */
  const createBulkCheck = (worktree: TaskRepository) => {
    let warned = false;
    return async () => {
      const files = await worktree.untrackedFiles();
      if (warned || files.length <= MANY_NEW_FILES) return undefined;
      warned = true;
      const folders = [...new Set(files.map(f => f.split('/')[0]))].slice(0, 5).join('、');
      return `有 ${files.length} 个新文件，位于 ${folders}。如果是依赖、缓存或构建产物，请删除或写进 .gitignore；如果确实需要，请再次提交。`;
    };
  };
  const engineerDeliverable = (worktree: TaskRepository, tooMany = createBulkCheck(worktree)) => ({
    document: {
      tool: 'submit_task',
      description: '当前工作完成后提交说明',
      schema: taskResultSchema,
      check: async (result: TaskResult) =>
        result.noChangesNeeded || (await worktree.isDirty()) ? tooMany() : noChanges,
    },
  });
  const engineerAccess = (env: ExecutionEnvironment, runner: CommandRunner) => ({
    workspace: createRoleWorkspace(env, 'write'),
    tools: { run_command: createCommandTool('engineer', runner), delete_file: createDeleteTool('engineer', runner, env) },
  });

  const implement = createStep({
    id: 'implement',
    inputSchema: nothing,
    outputSchema: nothing,
    execute: () => interruptible(async () => {
      const [confirmed, plan] = [readRequirements(), readDesign()];
      const { worktree, env, runner } = await ctx.workbench();
      ctx.emit({ type: 'environment_ready', isolation: env.isolation });
      let completed = store.readCompletedTasks();
      const record = (task: CompletedTask) => {
        completed = [...completed, task];
        store.writeCompletedTasks(completed);
        ctx.emit({ type: 'step_committed', step: task.taskId, commit: task.commit });
      };

      for (const [index, task] of plan.tasks.entries()) {
        if (completed.some(c => c.taskId === task.id)) continue;
        const existing = await worktree.findTaskCommit(task.id);
        if (existing) {
          record({ taskId: task.id, summary: task.title, commit: existing });
          continue;
        }
        // 有保存的对话就接着做；否则把上次留下的半成品存成备份，从最近的提交重做。
        if (!savedProgress(`engineer:${task.id}`)) await setAside(worktree, 'interrupted');
        ctx.emit({ type: 'step_started', step: task.id, title: task.title, index: index + 1, total: plan.tasks.length });
        const { value } = await run(
          'engineer',
          task.id,
          {
            requirements: confirmed,
            ...designInput(plan),
            ...(mode === 'lite' ? {} : { currentTask: task, completedTasks: completed.map(({ taskId, summary }) => ({ taskId, summary })) }),
          },
          engineerDeliverable(worktree),
          engineerAccess(env, runner),
        );
        const commit = (await worktree.isDirty()) ? await worktree.commitTask(task.id, task.title, value.summary) : undefined;
        record({ taskId: task.id, summary: value.summary, commit });
      }
      save('implementation', { tasks: completed });
      return {};
    }),
  });

  /**
   * 验证与返工。每个阶段的结果都写入 rounds.json，被打断后重跑这一步会跳过已完成的阶段。
   */
  const review = createStep({
    id: 'review',
    inputSchema: nothing,
    outputSchema: nothing,
    execute: () => interruptible(async () => {
      const confirmed = readRequirements();
      const plan = readDesign();
      const { worktree, env, runner } = await ctx.workbench();
      const rounds = store.readRounds();

      for (let round = 0; ; round++) {
        runner.round = round;
        const update = (patch: Partial<VerificationRound>): VerificationRound => {
          const next = { ...(rounds[round] ?? { round }), ...patch };
          rounds[round] = next;
          store.writeRounds(rounds);
          return next;
        };
        let state = update({});

        if (round > 0 && !state.fix) {
          const failures = failuresOf(rounds[round - 1]!);
          ctx.emit({ type: 'rework_started', round, maxRounds: MAX_REWORK, criteria: failures.map(f => f.criterionId) });
          state = update({ fix: await rework(round, failures, confirmed, plan) });
        }

        if (!state.claims) {
          if (!savedProgress(`tester:verify-${round}`)) await setAside(worktree, 'interrupted');
          const existing = new Set(await worktree.files());
          const diff = await worktree.diff();
          const questioned = state.fix?.disputes ?? [];
          let warned = false;
          // 故意不传工程师的说明、提交信息和之前几轮的结论，避免测试员受影响。
          const { value } = await run(
            'tester',
            `verify-${round}`,
            {
              requirements: confirmed,
              ...designInput(plan),
              diff: diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n……差异过长，其余部分请直接阅读文件` : diff,
              ...(questioned.length > 0 ? { questionedCriteria: questioned } : {}),
            },
            {
              document: {
                tool: 'submit_verification',
                description: '提交验证结果',
                schema: verificationSchemaFor(confirmed),
                // 只提醒一次：常见原因是误引用了自己写错的检查。坚持提交的，按规则判为失败。
                check: async (claims: Verification) => {
                  const wrong = warned ? undefined : findFailedEvidence(claims, store.readCommands());
                  warned = true;
                  return wrong;
                },
              },
            },
            {
              workspace: createTesterWorkspace(env, path => isTestFile(path) && !existing.has(path)),
              tools: { run_command: createCommandTool('tester', runner) },
            },
          );
          state = update({ claims: value });
        }

        if (!state.checked) {
          const { kept, tampered, ref } = await worktree.keepOnlyNewFiles(isTestFile);
          if (ref) ctx.emit({ type: 'changes_set_aside', reason: 'tester', ref });
          const step = `verify-${round}`;
          const testCommit =
            (await worktree.findTaskCommit(step)) ?? (kept.length > 0 ? await worktree.commitTask(step, `测试员新增测试（第 ${round + 1} 次验证）`, kept.join('\n')) : undefined);
          state = update({ testCommit, tampered: [...new Set([...(state.tampered ?? []), ...tampered])] });

          ctx.emit({ type: 'recheck_started', round });
          const { criteria: checked, defects } = await checkClaims({
            requirements: confirmed,
            claims: state.claims!,
            commands: store.readCommands(),
            round,
            language: ctx.config.language,
            recheck: async original => {
              const record = await runner.recheck(original);
              const modifiedFiles = await worktree.trackedChanges();
              if (modifiedFiles.length > 0) await worktree.discardChanges();
              return { record, modifiedFiles };
            },
          });
          await worktree.discardChanges();
          state = update({ checked, defects });
          const count = (status: CheckedCriterion['status']) => checked.filter(c => c.status === status).length;
          ctx.emit({ type: 'review_finished', round, passed: count('passed'), failed: count('failed'), unverified: count('unverified'), disputed: count('disputed'), defects: defects.length });
        }

        // 返工没有改动代码、问题却依旧，继续下去也不会有结果。
        const stuck = round > 0 && !state.fix?.commit;
        const done = failuresOf(state).length === 0 || stuck || round >= MAX_REWORK;
        if (done) {
          save('verification', state);
          return {};
        }
      }
    }),
  });

  /** 把测试员发现的问题交给工程师修复，返回修复提交。 */
  const rework = async (round: number, failures: Failure[], confirmed: Requirements, plan: Design) => {
    const { worktree, env, runner } = await ctx.workbench();
    const step = `fix-${round}`;
    const title = `返工 ${round}：修复 ${failures.map(f => f.criterionId).join('、')}`;
    const existing = await worktree.findTaskCommit(step);
    if (existing) return { commit: existing, summary: title };
    if (!savedProgress(`engineer:${step}`)) await setAside(worktree, 'interrupted');
    const commands = store.readCommands();
    const { value } = await run(
      'engineer',
      step,
      {
        requirements: confirmed,
        ...designInput(plan),
        failures: failures.map(({ criterionId, reason, notes, evidence }) => ({
          criterionId,
          reason,
          notes,
          commands: commands.filter(c => evidence.includes(c.id)).map(c => ({
            command: c.command,
            exitCode: c.exitCode,
            stdout: c.stdout?.slice(-MAX_FAILURE_OUTPUT),
            stderr: c.stderr?.slice(-MAX_FAILURE_OUTPUT),
          })),
        })),
      },
      {
        document: {
          tool: 'submit_task',
          description: '修复完成后提交说明，或对验收标准提出异议',
          schema: reworkResultSchemaFor(failures.map(f => f.criterionId)),
          check: async (result: TaskResult & { disputes: Dispute[] }) =>
            result.noChangesNeeded || result.disputes.length > 0 || (await worktree.isDirty()) ? undefined : noChanges,
        },
      },
      engineerAccess(env, runner),
    );
    const commit = (await worktree.isDirty()) ? await worktree.commitTask(step, title, value.summary) : undefined;
    return { ...(commit ? { commit } : {}), summary: value.summary, disputes: value.disputes };
  };

  return createWorkflow({
    id: WORKFLOW_ID,
    inputSchema: nothing,
    outputSchema: nothing,
    // 关闭 Mastra 的运行租约：它会让强杀后的恢复等待十几秒。并发保护由我们的任务锁负责。
    options: { autoRestartActiveRuns: false },
  })
    .then(requirements)
    .then(mode === 'lite' ? skipDesign : design)
    .then(implement)
    .then(review)
    .commit();
}

function applyResponse(gate: GateState, prompt: UserPrompt, response: UserResponse): GateState {
  const { dialogue } = gate;
  switch (response.action) {
    case 'reject':
      return { dialogue, decision: 'rejected' };
    case 'approve':
      return { dialogue, decision: 'approved' };
    case 'answer': {
      const questions = prompt.kind === 'questions' ? prompt.questions : [];
      return { dialogue: [...dialogue, { kind: 'answers', items: questions.map((question, i) => ({ question, answer: response.answers[i] ?? '' })) }] };
    }
    case 'revise': {
      if (prompt.kind === 'questions') return gate;
      const previous: Requirements | Design = prompt.document;
      return { dialogue: [...dialogue, { kind: 'revision', previous, feedback: response.feedback }] };
    }
  }
}
