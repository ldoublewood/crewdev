import { z } from 'zod';

const text = z.string().trim().min(1);

function unique(values: string[]): boolean {
  return new Set(values).size === values.length;
}

export const requirementsSchema = z.object({
  goal: text.describe('一句话说明要达成的目标'),
  scope: z.array(text).min(1).describe('本次要做的事'),
  outOfScope: z.array(text).describe('明确不做的事'),
  acceptanceCriteria: z
    .array(
      z.object({
        id: z.string().regex(/^AC-\d+$/, '编号格式应为 AC-1、AC-2……'),
        description: text.describe('一条可以验证的行为，不写命令、代码或自己推算的结果'),
      }),
    )
    .min(1)
    .refine(items => unique(items.map(i => i.id)), '验收标准编号不能重复'),
});
export type Requirements = z.infer<typeof requirementsSchema>;

/** 方案必须覆盖全部验收标准，且不能引用不存在的编号，所以按需求文档生成校验规则。 */
export function designSchemaFor(requirements: Requirements) {
  const known = requirements.acceptanceCriteria.map(c => c.id);
  return designShape.superRefine((design, ctx) => {
    const covered = new Set(design.tasks.flatMap(t => t.criteria));
    const unknown = [...covered].filter(id => !known.includes(id));
    const missing = known.filter(id => !covered.has(id));
    if (unknown.length) ctx.addIssue({ code: 'custom', path: ['tasks'], message: `引用了不存在的验收标准：${unknown.join(', ')}` });
    if (missing.length) ctx.addIssue({ code: 'custom', path: ['tasks'], message: `没有任务覆盖验收标准：${missing.join(', ')}` });
  });
}

const designShape = z.object({
  approach: text.describe('整体方案'),
  files: z
    .array(z.object({ path: text, change: z.enum(['create', 'modify', 'delete']), reason: text }))
    .describe('涉及的文件'),
  tasks: z
    .array(
      z.object({
        id: z.string().regex(/^T-\d+$/, '编号格式应为 T-1、T-2……'),
        title: text,
        description: text,
        criteria: z.array(z.string()).describe('这个任务对应的验收标准编号'),
      }),
    )
    .min(1)
    .refine(items => unique(items.map(i => i.id)), '任务编号不能重复'),
  risks: z.array(text),
});
export type Design = z.infer<typeof designShape>;

/** 工程师完成一个开发任务后的说明。 */
export const taskResultSchema = z.object({
  summary: text.describe('做了什么、为什么'),
  noChangesNeeded: z.boolean().default(false).describe('确认这个任务不需要改动任何文件时才设为 true'),
});
export type TaskResult = z.infer<typeof taskResultSchema>;

/** 返工时还可以对验收标准本身提出异议，由测试员在下一轮独立判断。 */
export function reworkResultSchemaFor(failedIds: string[]) {
  return taskResultSchema.extend({
    disputes: z
      .array(z.object({ criterionId: z.string().refine(id => failedIds.includes(id), `只能是这些编号：${failedIds.join(', ')}`), reason: text }))
      .default([])
      .describe('认为验收标准本身有误时填写，说明它与哪条需求或标准矛盾'),
  });
}
export type Dispute = { criterionId: string; reason: string };

const verificationShape = z.object({
  results: z.array(
    z.object({
      criterionId: z.string(),
      status: z.enum(['passed', 'failed', 'unverified', 'disputed']).describe('disputed 表示标准本身自相矛盾或与需求冲突，无法据此判断代码'),
      evidence: z.array(z.string()).describe('执行日志编号；没有执行过命令就留空'),
      notes: z.string(),
    }),
  ),
  defects: z
    .array(
      z.object({
        summary: text.describe('输入、期望和实际结果'),
        file: text,
        line: z.number().int().min(1),
        evidence: z.array(z.string()).describe('能复现问题的执行日志编号：命令断言正确的行为，因此以非 0 退出'),
      }),
    )
    .max(5)
    .default([])
    .describe('验收标准没有覆盖到、但你确认存在的缺陷，尤其是改动破坏了已有行为'),
  risks: z
    .array(z.object({ file: text, line: z.number().int().min(1), reason: text }))
    .max(5)
    .default([])
    .describe('最值得人工查看的几处代码，行号以当前文件为准；已确认的缺陷不要写在这里'),
  notVerified: z.array(text).default([]).describe('验收标准之外，你没有验证但用户应该知道的内容'),
});
export type Verification = z.infer<typeof verificationShape>;

export function verificationSchemaFor(requirements: Requirements) {
  return verificationShape.superRefine((doc, ctx) => {
    requireSameIds(doc.results.map(r => r.criterionId), requirements.acceptanceCriteria.map(c => c.id), 'results', ctx);
  });
}

function requireSameIds(actual: string[], expected: string[], path: string, ctx: z.RefinementCtx): void {
  const same = unique(actual) && actual.length === expected.length && expected.every(id => actual.includes(id));
  if (!same) ctx.addIssue({ code: 'custom', path: [path], message: `必须与这些编号一一对应：${expected.join(', ')}` });
}

export const MAX_QUESTIONS = 3;
export const questionsSchema = z.object({
  questions: z.array(text).min(1).max(MAX_QUESTIONS).describe('只问会影响结果的关键歧义'),
});
