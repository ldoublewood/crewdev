import { z } from 'zod';
import { sayIn, type Language } from './language.js';
import { designSchemaFor, requirementsSchema, type Design, type Requirements } from './documents/schemas.js';

export type GatePhase = 'requirements' | 'design';

/** 引擎停下来等用户回答的问题。promptId 用来保证同一个问题只会被回答一次。 */
export type UserPrompt =
  | { promptId: string; kind: 'questions'; questions: string[] }
  | { promptId: string; kind: 'confirm-requirements'; document: Requirements }
  | { promptId: string; kind: 'confirm-design'; document: Design; requirements: Requirements };

export const userResponseSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('answer'), answers: z.array(z.string()) }),
  /** document 是用户直接改过的文档；不传表示原样同意。 */
  z.object({ action: z.literal('approve'), document: z.unknown().optional() }),
  z.object({ action: z.literal('revise'), feedback: z.string().trim().min(1) }),
  z.object({ action: z.literal('reject') }),
]);
export type UserResponse = z.infer<typeof userResponseSchema>;

/** 检查回答与问题是否匹配。返回错误说明，匹配时返回 undefined。界面可以提前调用它来提示用户。 */
export function checkResponse(prompt: UserPrompt, response: UserResponse, language: Language = 'zh'): string | undefined {
  const say = sayIn(language);
  if (prompt.kind === 'questions') {
    if (response.action === 'reject') return undefined;
    if (response.action !== 'answer') return say('这里需要回答问题', 'this prompt needs answers');
    return response.answers.length === prompt.questions.length ? undefined : say('回答数量与问题数量不一致', 'the number of answers does not match the questions');
  }
  if (response.action === 'answer') return say('这里需要确认文档', 'this prompt needs a decision on the document');
  if (response.action !== 'approve' || response.document === undefined) return undefined;
  const schema = prompt.kind === 'confirm-requirements' ? requirementsSchema : designSchemaFor(prompt.requirements);
  const parsed = schema.safeParse(response.document);
  return parsed.success ? undefined : z.prettifyError(parsed.error);
}
