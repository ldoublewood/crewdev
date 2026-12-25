import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { MastraModelConfig } from '@mastra/core/llm';
import { z } from 'zod';
import type { CrewConfig, Role } from '../config/config.js';
import {
  designSchemaFor,
  implementationSchemaFor,
  MAX_QUESTIONS,
  questionsSchema,
  requirementsSchema,
  verificationSchemaFor,
  type Design,
  type Requirements,
} from '../documents/schemas.js';
import type { DocumentName, EngineEventBody } from '../events.js';
import { userResponseSchema, type GatePhase, type UserPrompt, type UserResponse } from '../prompts.js';
import { runRole, type Deliverable } from '../roles/run-role.js';
import type { GateState, TaskStore } from '../store/task-store.js';

export const WORKFLOW_ID = 'crew';

export interface WorkflowContext {
  store: TaskStore;
  config: CrewConfig;
  repository: string;
  resolveModel: (role: Role, model: string) => MastraModelConfig;
  emit: (event: EngineEventBody) => void;
}

/** 步骤之间不传内容，交接文档一律从任务目录读取。 */
const nothing = z.object({});
const resumeSchema = z.object({ promptId: z.string(), response: userResponseSchema });
const suspendSchema = z.object({ promptId: z.string() });

/** 流程顺序固定写在这里，任何 agent 都不能改变它。 */
export function createCrewWorkflow(ctx: WorkflowContext) {
  const { store } = ctx;
  let totalTokens = store.totalTokens();
  const recordUsage = (role: Role, inputTokens: number, outputTokens: number) => {
    totalTokens += inputTokens + outputTokens;
    ctx.emit({ type: 'usage', role, inputTokens, outputTokens, totalTokens });
  };

  const run = <D extends Record<string, Deliverable<unknown>>>(role: Role, input: unknown, deliverables: D) => {
    const modelName = ctx.config.roles[role].model;
    const model = ctx.resolveModel(role, modelName);
    return runRole({ role, model, modelName, language: ctx.config.language, input, deliverables, emit: ctx.emit, recordUsage });
  };
  const save = (name: DocumentName, document: unknown) => {
    ctx.emit({ type: 'document_saved', name, path: store.writeDocument(name, document) });
  };
  const readRequirements = () => store.readDocument('requirements', requirementsSchema);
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
      execute: async ({ resumeData, suspend, bail }) => {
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
      },
    });

  const requirements = gateStep('requirements', async (gate, promptId) => {
    const submit = { tool: 'submit_requirements', description: '提交需求文档', schema: requirementsSchema };
    const ask = { tool: 'ask_user', description: `向用户提问，最多 ${MAX_QUESTIONS} 个，只有一次机会`, schema: questionsSchema };
    const input = { request: store.readTask().request, repository: ctx.repository, dialogue: gate.dialogue };
    // 整个任务只允许提问一轮，之后不再提供提问工具。
    if (gate.dialogue.length > 0) {
      const { value } = await run('productManager', input, { document: submit });
      return { promptId, kind: 'confirm-requirements', document: value };
    }
    const result = await run('productManager', input, { document: submit, questions: ask });
    return result.kind === 'questions'
      ? { promptId, kind: 'questions', questions: result.value.questions }
      : { promptId, kind: 'confirm-requirements', document: result.value };
  });

  const design = gateStep('design', async (gate, promptId) => {
    const confirmed = readRequirements();
    const { value } = await run(
      'architect',
      { requirements: confirmed, repository: ctx.repository, dialogue: gate.dialogue },
      { document: { tool: 'submit_design', description: '提交设计文档', schema: designSchemaFor(confirmed) } },
    );
    return { promptId, kind: 'confirm-design', document: value, requirements: confirmed };
  });

  const implement = createStep({
    id: 'implement',
    inputSchema: nothing,
    outputSchema: nothing,
    execute: async () => {
      const confirmed = readDesign();
      const { value } = await run(
        'engineer',
        { requirements: readRequirements(), design: confirmed },
        { document: { tool: 'submit_implementation', description: '提交实现说明', schema: implementationSchemaFor(confirmed) } },
      );
      save('implementation', value);
      return {};
    },
  });

  const verify = createStep({
    id: 'verify',
    inputSchema: nothing,
    outputSchema: nothing,
    execute: async () => {
      const confirmed = readRequirements();
      // 故意不传工程师的实现说明，避免测试员受其自我评价影响。
      const { value } = await run(
        'tester',
        { requirements: confirmed, design: readDesign() },
        { document: { tool: 'submit_verification', description: '提交验证结果', schema: verificationSchemaFor(confirmed) } },
      );
      save('verification', value);
      return {};
    },
  });

  return createWorkflow({
    id: WORKFLOW_ID,
    inputSchema: nothing,
    outputSchema: nothing,
    // 关闭 Mastra 的运行租约：它会让强杀后的恢复等待十几秒。并发保护由我们的任务锁负责。
    options: { autoRestartActiveRuns: false },
  })
    .then(requirements)
    .then(design)
    .then(implement)
    .then(verify)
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
