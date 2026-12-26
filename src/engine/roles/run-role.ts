import { Agent } from '@mastra/core/agent';
import type { MastraModelConfig } from '@mastra/core/llm';
import { noopLogger } from '@mastra/core/logger';
import { createTool, type ToolAction } from '@mastra/core/tools';
import type { Workspace } from '@mastra/core/workspace';
import type { z } from 'zod';
import type { CrewConfig, Role, TaskMode } from '../config/config.js';
import { CrewError } from '../errors.js';
import type { EngineEventBody } from '../events.js';
import type { ModelUsage } from '../budget/pricing.js';
import { instructionsFor } from './instructions.js';
import { FILE_WRITE_TOOL_NAMES } from './role-tools.js';

/** 不合格的交付最多重做 2 次，加上第一次共 3 次机会。 */
const MAX_FAILURES = 3;
/** 一次工作最多调用模型的次数，防止原地打转。 */
const MAX_STEPS = 60;
/** 供应商建立连接后一直不返回内容时，按出错处理。 */
const MODEL_TIMEOUT = { firstChunkMs: 180_000, stepMs: 900_000 };

export interface Deliverable<T> {
  tool: string;
  description: string;
  schema: z.ZodType<T>;
  /** 格式之外的检查，返回问题说明。 */
  check?(value: T): Promise<string | undefined>;
}

export interface RunRoleOptions<D extends Record<string, Deliverable<unknown>>> {
  role: Role;
  model: MastraModelConfig;
  modelName: string;
  language: CrewConfig['language'];
  input: unknown;
  /** 可以交付的内容。交付任意一种后，该角色的工作结束。 */
  deliverables: D;
  emit: (event: EngineEventBody) => void;
  recordUsage: (role: Role, usage: ModelUsage) => void;
  /** 文件工具；不传表示这个角色不接触文件。 */
  workspace?: Workspace;
  /** 除提交工具之外的工具，例如执行命令。 */
  tools?: Record<string, ToolAction<any, any, any, any, any>>;
  signal: AbortSignal;
  /** 上次保存的对话。有它就接着做，否则从头开始。 */
  resumeFrom?: { messages: unknown[]; failures: number };
  /** 每次调用模型之前保存对话。 */
  saveProgress: (progress: { messages: unknown[]; failures: number }) => void;
  /** 每次调用模型之前执行，抛错则停止工作。 */
  beforeModelCall: () => Promise<void>;
  mode: TaskMode;
  /** 替换角色默认的说明，供对比评测使用。 */
  instructions?: string;
}

export type Delivered<D extends Record<string, Deliverable<unknown>>> = {
  [K in keyof D]: { kind: K; value: D[K] extends Deliverable<infer T> ? T : never };
}[keyof D];

/** 让一个角色工作，直到它交出通过校验的文档，或者用完重做次数。 */
export async function runRole<D extends Record<string, Deliverable<unknown>>>(options: RunRoleOptions<D>): Promise<Delivered<D>> {
  const { role, emit, deliverables } = options;
  let delivered: Delivered<D> | undefined;
  const submitTools = Object.fromEntries(
    Object.entries(deliverables).map(([kind, item]) => [
      item.tool,
      createTool({
        id: item.tool,
        description: item.description,
        inputSchema: item.schema,
        execute: async value => {
          const problem = await item.check?.(value);
          if (problem) return { error: true, message: problem };
          // 只认第一份合格的交付，同一轮里的后续提交忽略。
          delivered ??= { kind, value } as Delivered<D>;
          return { accepted: true };
        },
      }),
    ]),
  );
  const agent = new Agent({
    id: role,
    name: role,
    instructions: options.instructions ?? instructionsFor(role, options.language, options.mode),
    model: options.model,
    tools: { ...options.tools, ...submitTools },
    ...(options.workspace ? { workspace: options.workspace } : {}),
  });
  agent.__setLogger(noopLogger);

  let messages: ModelMessages = (options.resumeFrom?.messages as ModelMessages | undefined) ?? [user(`本次工作的输入（JSON）：\n${JSON.stringify(options.input, null, 2)}`)];
  let failures = options.resumeFrom?.failures ?? 0;
  let lastReason = '';
  const fail = (reason: string) => {
    failures += 1;
    lastReason = reason;
    if (failures < MAX_FAILURES) emit({ type: 'role_retry', role, attempt: failures, reason });
  };

  /** 不能在 Mastra 的回调里抛错：它会当成模型错误重试并打印到终端。改为记下原因并中止这次运行。 */
  let stopped: unknown;
  const stop = new AbortController();

  emit({ type: 'role_started', role, model: options.modelName });
  while (!delivered && failures < MAX_FAILURES) {
    const failuresBefore = failures;
    const stream = await agent.stream(
      messages,
      {
        maxSteps: MAX_STEPS,
        abortSignal: AbortSignal.any([options.signal, stop.signal]),
        modelSettings: { timeout: MODEL_TIMEOUT },
        prepareStep: async args => {
          options.saveProgress({ messages: args.messages, failures });
          try {
            await options.beforeModelCall();
          } catch (error) {
            stopped = error;
            stop.abort();
          }
          return undefined;
        },
        // 用量在这里记录，保证早于下一次预算检查。
        onStepFinish: ({ usage }: { usage?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } }) => {
          if (!usage?.inputTokens && !usage?.outputTokens) return;
          options.recordUsage(role, {
            inputTokens: usage.inputTokens ?? 0,
            cachedInputTokens: usage.cachedInputTokens ?? 0,
            outputTokens: usage.outputTokens ?? 0,
          });
        },
        stopWhen: () => delivered !== undefined || failures >= MAX_FAILURES,
      },
    );
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'error') {
        if (stopped) throw stopped;
        options.signal.throwIfAborted();
        throw new CrewError('MODEL_ERROR', `${options.modelName}: ${describeError(chunk.payload.error)}`);
      } else if (chunk.type === 'tool-result' && chunk.payload.toolName in submitTools) {
        // 校验不通过时，Mastra 不会执行工具，而是把错误作为结果返回给模型。
        const result = chunk.payload.result as { error?: boolean; message?: string } | undefined;
        if (result?.error) fail(result.message ?? '格式不合格');
      } else if (chunk.type === 'tool-result' && FILE_WRITE_TOOL_NAMES.includes(chunk.payload.toolName)) {
        const { path } = (chunk.payload.args ?? {}) as { path?: string };
        if (path && !chunk.payload.isError) emit({ type: 'file_changed', role, path });
      } else if (chunk.type === 'tool-error' && chunk.payload.toolName in submitTools) {
        // 其他工具出错属于正常工作过程，模型会看到错误并自行调整。
        fail(describeError(chunk.payload.error));
      }
    }
    if (stopped) throw stopped;
    options.signal.throwIfAborted();
    if (delivered) break;
    if (failures === failuresBefore) fail('没有提交工作成果');
    // 带上已有的对话，让它接着做，而不是从头再来。
    messages = [...(messages as unknown[]), ...((await stream.response).messages as ModelMessages), user(`还没有收到合格的交付：${lastReason}\n请用提交工具重新提交。`)] as ModelMessages;
  }
  if (!delivered) throw new CrewError('ROLE_FAILED', `${role}: ${lastReason}`);
  emit({ type: 'role_finished', role });
  return delivered;
}

type ModelMessages = Exclude<Parameters<Agent['stream']>[0], string | string[]> & unknown[];

function user(content: string) {
  return { role: 'user' as const, content };
}

function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { statusCode, message } = error as { statusCode?: number; message: unknown };
    return statusCode && statusCode >= 400 ? `HTTP ${statusCode} ${message}` : String(message);
  }
  return typeof error === 'string' ? error : JSON.stringify(error);
}
