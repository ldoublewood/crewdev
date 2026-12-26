import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import type { Role } from '../config/config.js';
import type { Design, Requirements } from '../documents/schemas.js';
import type { DialogueEntry } from '../store/task-store.js';

interface DemoInput {
  request: string;
  requirements: Requirements;
  design: Design;
  dialogue: DialogueEntry[];
  /** 精简模式没有。 */
  currentTask?: Design['tasks'][number];
}

interface ToolCall {
  tool: string;
  input: unknown;
}

/** 按固定脚本回答的模拟模型。它不理解需求，只用来演示和测试流程。 */
export function createDemoModel(role: Role, delayMs = 400) {
  return new MastraLanguageModelV2Mock({
    provider: 'demo',
    modelId: 'scripted',
    doStream: async ({ prompt }) => {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      const text = prompt.flatMap(m => (m.role === 'user' ? m.content.flatMap(p => (p.type === 'text' ? [p.text] : [])) : []))[0] ?? '';
      const input = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as DemoInput;
      // 已经有几条工具结果，就说明脚本进行到第几步。
      const step = prompt.filter(m => m.role === 'tool').length;
      return toolCallStream(SCRIPTS[role](input, step));
    },
  });
}

let callCount = 0;

/** 生成“调用一次工具”的模型输出流，测试也用它编写脚本。 */
export function toolCallStream({ tool, input }: ToolCall) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start' as const, warnings: [] },
        { type: 'tool-call' as const, toolCallId: `demo-${++callCount}`, toolName: tool, input: JSON.stringify(input) },
        {
          type: 'finish' as const,
          finishReason: 'tool-calls' as const,
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        },
      ],
    }),
  };
}

const SCRIPTS: Record<Role, (input: DemoInput, step: number) => ToolCall> = {
  productManager: ({ request, dialogue }) => {
    if (dialogue.length === 0) return { tool: 'ask_user', input: { questions: ['[模拟] 这个需求有没有必须兼容的旧行为？'] } };
    const notes = dialogue.flatMap(d =>
      d.kind === 'revision' ? [`[模拟] 按意见修改：${d.feedback}`] : d.items.map(i => `[模拟] 按回答处理：${i.answer || '（未回答）'}`),
    );
    return {
      tool: 'submit_requirements',
      input: {
        goal: `[模拟] ${request}`,
        scope: ['[模拟] 实现需求描述的功能', ...notes],
        outOfScope: ['[模拟] 与需求无关的重构'],
        acceptanceCriteria: [
          { id: 'AC-1', description: '[模拟] 新功能的测试通过' },
          { id: 'AC-2', description: '[模拟] 已有测试全部通过' },
        ],
      },
    };
  },
  architect: ({ requirements, dialogue }) => ({
    tool: 'submit_design',
    input: {
      approach: ['[模拟] 在现有结构上做最小改动', ...dialogue.flatMap(d => (d.kind === 'revision' ? [`按意见修改：${d.feedback}`] : []))].join('；'),
      files: [{ path: 'crew-demo/T-1.txt', change: 'create', reason: '[模拟] 放置新功能' }],
      tasks: [
        {
          id: 'T-1',
          title: '[模拟] 实现功能并补充测试',
          description: '[模拟] 示例任务',
          criteria: requirements.acceptanceCriteria.map(c => c.id),
        },
      ],
      risks: ['[模拟] 这是模拟模型生成的内容，不代表真实分析'],
    },
  }),
  engineer: ({ currentTask = { id: 'T-1', title: '[模拟] 示例' } as Design['tasks'][number] }, step) => {
    const path = `crew-demo/${currentTask.id}.txt`;
    if (step === 0) return { tool: 'mastra_workspace_write_file', input: { path, content: `${currentTask.title}\n`, overwrite: true } };
    if (step === 1) return { tool: 'run_command', input: { command: `cat ${path}` } };
    return { tool: 'submit_task', input: { summary: '[模拟] 只写了一个示例文件，没有实现需求' } };
  },
  tester: ({ requirements }) => ({
    tool: 'submit_verification',
    input: {
      results: requirements.acceptanceCriteria.map(c => ({
        criterionId: c.id,
        status: 'unverified',
        evidence: [],
        notes: '[模拟] 没有真正验证',
      })),
    },
  }),
};
