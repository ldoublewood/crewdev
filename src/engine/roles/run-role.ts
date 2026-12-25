import { Agent } from '@mastra/core/agent';
import type { MastraModelConfig } from '@mastra/core/llm';
import { createTool } from '@mastra/core/tools';
import type { z } from 'zod';
import type { CrewConfig, Role } from '../config/config.js';
import { CrewError } from '../errors.js';
import type { EngineEventBody } from '../events.js';
import { instructionsFor } from './instructions.js';

/** 不合格的交付最多重做 2 次，加上第一次共 3 次机会。 */
const MAX_FAILURES = 3;
const MAX_STEPS = 40;

export interface Deliverable<T> {
  tool: string;
  description: string;
  schema: z.ZodType<T>;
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
  recordUsage: (role: Role, inputTokens: number, outputTokens: number) => void;
}

export type Delivered<D extends Record<string, Deliverable<unknown>>> = {
  [K in keyof D]: { kind: K; value: D[K] extends Deliverable<infer T> ? T : never };
}[keyof D];

/** 让一个角色工作，直到它交出通过校验的文档，或者用完重做次数。 */
export async function runRole<D extends Record<string, Deliverable<unknown>>>(options: RunRoleOptions<D>): Promise<Delivered<D>> {
  const { role, emit, deliverables } = options;
  let delivered: Delivered<D> | undefined;
  const tools = Object.fromEntries(
    Object.entries(deliverables).map(([kind, item]) => [
      item.tool,
      createTool({
        id: item.tool,
        description: item.description,
        inputSchema: item.schema,
        execute: async value => {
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
    instructions: instructionsFor(role, options.language),
    model: options.model,
    tools,
  });

  const messages = [`本次工作的输入（JSON）：\n${JSON.stringify(options.input, null, 2)}`];
  let failures = 0;
  let lastReason = '';
  const fail = (reason: string) => {
    failures += 1;
    lastReason = reason;
    if (failures < MAX_FAILURES) emit({ type: 'role_retry', role, attempt: failures, reason });
  };

  emit({ type: 'role_started', role, model: options.modelName });
  while (!delivered && failures < MAX_FAILURES) {
    const failuresBefore = failures;
    const stream = await agent.stream(
      messages.map(content => ({ role: 'user' as const, content })),
      { maxSteps: MAX_STEPS, stopWhen: () => delivered !== undefined || failures >= MAX_FAILURES },
    );
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'error') {
        throw new CrewError('ROLE_FAILED', `${role}: ${describeError(chunk.payload.error)}`);
      } else if (chunk.type === 'step-finish') {
        const usage = chunk.payload.output.usage;
        options.recordUsage(role, usage.inputTokens ?? 0, usage.outputTokens ?? 0);
      } else if (chunk.type === 'tool-result' && chunk.payload.toolName in tools) {
        // 校验不通过时，Mastra 不会执行工具，而是把错误作为结果返回给模型。
        const result = chunk.payload.result as { error?: boolean; message?: string } | undefined;
        if (result?.error) fail(result.message ?? '格式不合格');
      } else if (chunk.type === 'tool-error') {
        fail(describeError(chunk.payload.error));
      }
    }
    if (!delivered && failures === failuresBefore) fail('没有提交文档');
    if (!delivered) messages.push(`还没有收到合格的交付：${lastReason}\n请用提交工具重新提交。`);
  }
  if (!delivered) throw new CrewError('ROLE_FAILED', `${role}: ${lastReason}`);
  emit({ type: 'role_finished', role });
  return delivered;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
}
