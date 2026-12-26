import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import type { Role } from '../engine/config/config.js';
import { toolCallStream } from '../engine/models/demo-model.js';

/** 每次回答前等待的时间，让观看的人跟得上。 */
const THINKING_MS = 1500;

type Call = { tool: string; input: unknown };
type Input = { dialogue?: unknown[]; failures?: unknown[]; diff?: string };

const SLUGIFY = (tail: string) => `// 把标题变成网址里可用的短名称。maxLength 可选，限制结果的最大长度。
export function slugify(text, maxLength) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (maxLength === undefined || slug.length <= maxLength) return slug;
  return slug.slice(0, maxLength)${tail};
}
`;

const CHECK_FILE = 'test/max-length.test.js';
const CHECKS = `import assert from 'node:assert/strict';
import test from 'node:test';
import { slugify } from '../slugify.js';

test('AC-1 不传 maxLength 时结果不变', () => {
  assert.equal(slugify('  Hello,   World! '), 'hello-world');
});

test('AC-2 结果长度不超过 maxLength', () => {
  for (let max = 0; max < 12; max++) assert.ok(slugify('Hello World', max).length <= max);
});

test('AC-3 截断后不以连字符结尾', () => {
  assert.equal(slugify('Hello World', 6), 'hello');
});
`;

const write = (path: string, content: string): Call => ({ tool: 'mastra_workspace_write_file', input: { path, content, overwrite: true } });
const run = (command: string): Call => ({ tool: 'run_command', input: { command } });

/** 每个角色按第几步给出回答。工程师第一次故意留下一个错误，用来展示测试员和程序如何发现它。 */
const SCRIPTS: Record<Role, (input: Input, evidence: string[]) => Call[]> = {
  productManager: ({ dialogue = [] }) => [
    dialogue.length === 0
      ? { tool: 'ask_user', input: { questions: ['maxLength 比第一个单词还短时，是直接截断单词，还是返回空字符串？'] } }
      : {
          tool: 'submit_requirements',
          input: {
            goal: '给 slugify 增加可选参数 maxLength，限制结果的最大长度',
            scope: ['增加第二个可选参数 maxLength', '超过长度时截断，必要时可以截断单词'],
            outOfScope: ['改变现有的字符处理规则'],
            acceptanceCriteria: [
              { id: 'AC-1', description: '不传 maxLength 时，结果与现在完全相同' },
              { id: 'AC-2', description: '传入 maxLength 时，结果的长度不超过它' },
              { id: 'AC-3', description: '截断后的结果不以连字符结尾' },
            ],
          },
        },
  ],
  architect: () => [
    {
      tool: 'submit_design',
      input: {
        approach: '在现有函数末尾增加截断，不改变前面的处理步骤',
        files: [{ path: 'slugify.js', change: 'modify', reason: '增加 maxLength 参数' }],
        tasks: [{ id: 'T-1', title: '增加 maxLength 参数', description: '截断并去掉结尾的连字符', criteria: ['AC-1', 'AC-2', 'AC-3'] }],
        risks: ['截断位置正好落在连字符上'],
      },
    },
  ],
  engineer: ({ failures }) =>
    failures
      ? [write('slugify.js', SLUGIFY(".replace(/-+$/, '')")), run('npm test'), { tool: 'submit_task', input: { summary: '截断后再去掉结尾的连字符' } }]
      : [
          { tool: 'mastra_workspace_read_file', input: { path: 'slugify.js' } },
          write('slugify.js', SLUGIFY('')),
          run('npm test'),
          { tool: 'submit_task', input: { summary: '增加了可选参数 maxLength，超过长度时截断' } },
        ],
  tester: ({ diff = '' }, evidence) => {
    const again = diff.includes(CHECK_FILE);
    const check = (id: string) => run(`node --test --test-name-pattern=${id} ${CHECK_FILE}`);
    const ids = evidence.slice(-3);
    return [
      ...(again ? [] : [write(CHECK_FILE, CHECKS)]),
      check('AC-1'),
      check('AC-2'),
      check('AC-3'),
      {
        tool: 'submit_verification',
        input: {
          results: [
            { criterionId: 'AC-1', status: 'passed', evidence: [ids[0]], notes: '多余的空格和标点仍按原来的方式处理' },
            { criterionId: 'AC-2', status: 'passed', evidence: [ids[1]], notes: '从 0 到 11 逐个检查了长度' },
            { criterionId: 'AC-3', status: again ? 'passed' : 'failed', evidence: [ids[2]], notes: again ? '截断位置落在连字符上时，结果是 hello' : '“Hello World”限制为 6 时得到“hello-”，以连字符结尾' },
          ],
        },
      },
    ];
  },
};

/** 演示用的模拟模型：回答是预先写好的，只会完成给 slugify 增加 maxLength 这一个需求。 */
export function createScriptedModel(role: Role) {
  return new MastraLanguageModelV2Mock({
    provider: 'demo',
    modelId: 'scripted',
    doStream: async ({ prompt }) => {
      await new Promise(done => setTimeout(done, THINKING_MS));
      const text = prompt.flatMap(m => (m.role === 'user' ? m.content.flatMap(p => (p.type === 'text' ? [p.text] : [])) : []))[0] ?? '';
      const input = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)) as Input;
      const results = prompt.filter(m => m.role === 'tool');
      const evidence = [...JSON.stringify(results).matchAll(/执行日志编号：(cmd-\d+)/g)].map(m => m[1]!);
      const steps = SCRIPTS[role](input, evidence);
      return toolCallStream(steps[Math.min(results.length, steps.length - 1)]!);
    },
  });
}
