import { useState, type ReactNode } from 'react';
import type { UserPrompt } from '../../src/engine/index.js';
import { api, type Prompt } from './api.js';
import { useAction } from './hooks.js';
import { ErrorText, ROLE_NAMES } from './ui.js';

/** 轮到用户时显示的面板。答复成功后由实时更新把它移除。 */
export function PromptPanel({ taskId, prompt }: { taskId: string; prompt: Prompt }) {
  const { busy, error, run } = useAction();
  const [sent, setSent] = useState(false);
  const send = (answer: object) =>
    void run(async () => {
      await api('POST', `/api/tasks/${taskId}/prompts/${encodeURIComponent(prompt.id)}/answer`, answer);
      setSent(true);
    });
  const disabled = busy || sent;
  return (
    <section className="your-turn" aria-live="polite">
      <Body prompt={prompt} send={send} disabled={disabled} />
      <ErrorText>{error}</ErrorText>
    </section>
  );
}

type Send = (answer: object) => void;

function Body({ prompt, send, disabled }: { prompt: Prompt; send: Send; disabled: boolean }) {
  switch (prompt.kind) {
    case 'gate':
      return prompt.payload.kind === 'questions' ? <Questions questions={prompt.payload.questions} send={send} disabled={disabled} /> : <Gate prompt={prompt.payload} send={send} disabled={disabled} />;
    case 'approval': {
      const { role, kind, command, reasons, network } = prompt.payload;
      return (
        <>
          <h2>{ROLE_NAMES[role]}请求{kind === 'delete' ? '删除文件' : '执行命令'}</h2>
          <pre className="command">{command}</pre>
          <p>需要你同意，因为：{reasons.join('；')}。{network && '同意后，这条命令可以访问常用的依赖安装源。'}</p>
          <WithFeedback label="不同意" placeholder="原因或替代做法（可以不填）" disabled={disabled} onSend={feedback => send({ decision: 'deny', feedback })}>
            <button type="button" className="primary" disabled={disabled} onClick={() => send({ decision: 'once' })}>同意这一次</button>
            <button type="button" disabled={disabled} onClick={() => send({ decision: 'always' })}>本任务内都同意</button>
          </WithFeedback>
        </>
      );
    }
    case 'budget': {
      const { tokens, cost, limits } = prompt.payload;
      const double = (limit: number | null, used: number | undefined) => (limit !== null && used !== undefined && used >= limit ? Math.max(limit, used) * 2 : limit);
      const raised = { maxCost: double(limits.maxCost, cost), maxTokens: double(limits.maxTokens, tokens) };
      return (
        <>
          <h2>用量达到了上限</h2>
          <p>已用 {tokens.toLocaleString()} token{cost !== undefined && `，约 ${cost.toFixed(4)} 美元`}。上限是 {limits.maxTokens?.toLocaleString() ?? '不限'} token、{limits.maxCost ?? '不限'} 美元。</p>
          <div className="actions">
            <button type="button" className="primary" disabled={disabled} onClick={() => send({ action: 'raise', limits: raised })}>提高到 {raised.maxTokens?.toLocaleString() ?? '不限'} token、{raised.maxCost?.toFixed(2) ?? '不限'} 美元</button>
            <button type="button" disabled={disabled} onClick={() => send({ action: 'stop' })}>停止，按现有进度出报告</button>
          </div>
        </>
      );
    }
    case 'retry':
      return (
        <>
          <h2>任务停下来了</h2>
          <p>{prompt.payload.error}</p>
          <p>进度已经保存。处理好之后，会从停下的地方继续。</p>
          <div className="actions"><button type="button" className="primary" disabled={disabled} onClick={() => send({ action: 'continue' })}>继续任务</button></div>
        </>
      );
  }
}

function Questions({ questions, send, disabled }: { questions: string[]; send: Send; disabled: boolean }) {
  const [answers, setAnswers] = useState(() => questions.map(() => ''));
  return (
    <form onSubmit={event => {
      event.preventDefault();
      send({ action: 'answer', answers });
    }}>
      <h2>产品经理有 {questions.length} 个问题</h2>
      {questions.map((question, i) => (
        <label key={i} className="question">{question}
          <textarea rows={2} value={answers[i]} onChange={e => setAnswers(answers.map((a, j) => (i === j ? e.target.value : a)))} />
        </label>
      ))}
      <div className="actions"><button type="submit" className="primary" disabled={disabled}>回答并继续</button><span className="hint">没有想法的可以留空，由产品经理决定。</span></div>
    </form>
  );
}

function Gate({ prompt, send, disabled }: { prompt: Exclude<UserPrompt, { kind: 'questions' }>; send: Send; disabled: boolean }) {
  return (
    <>
      <h2>{prompt.kind === 'confirm-requirements' ? '这些需求和验收标准对吗？' : '同意这个方案吗？'}</h2>
      {prompt.kind === 'confirm-requirements' ? (
        <>
          <p>{prompt.document.goal}</p>
          <h3>验收标准</h3>
          <ul className="criteria">{prompt.document.acceptanceCriteria.map(c => <li key={c.id}><strong>{c.id}</strong> {c.description}</li>)}</ul>
          <List title="要做" items={prompt.document.scope} />
          <List title="不做" items={prompt.document.outOfScope} />
        </>
      ) : (
        <>
          <p>{prompt.document.approach}</p>
          <List title="任务" items={prompt.document.tasks.map(t => `${t.id} ${t.title}`)} />
          <List title="涉及的文件" items={prompt.document.files.map(f => `${f.path}：${f.reason}`)} />
          <List title="风险" items={prompt.document.risks} />
        </>
      )}
      <WithFeedback label="提修改意见" placeholder="哪里需要改？" required disabled={disabled} onSend={feedback => send({ action: 'revise', feedback })}>
        <button type="button" className="primary" disabled={disabled} onClick={() => send({ action: 'approve' })}>同意，继续</button>
        <button type="button" className="last" disabled={disabled} onClick={() => confirm('放弃这个任务？') && send({ action: 'reject' })}>放弃任务</button>
      </WithFeedback>
    </>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  return items.length === 0 ? null : <><h3>{title}</h3><ul>{items.map((item, i) => <li key={i}>{item}</li>)}</ul></>;
}

/** 一组按钮，其中一个点开后可以填写说明。 */
function WithFeedback({ label, placeholder, required = false, disabled, onSend, children }: { label: string; placeholder: string; required?: boolean; disabled: boolean; onSend: (text: string) => void; children: ReactNode }) {
  const [text, setText] = useState<string>();
  if (text === undefined) return <div className="actions">{children}<button type="button" disabled={disabled} onClick={() => setText('')}>{label}</button></div>;
  return (
    <form className="feedback" onSubmit={event => {
      event.preventDefault();
      onSend(text);
    }}>
      <label>{placeholder}<textarea autoFocus rows={3} required={required} maxLength={5000} value={text} onChange={e => setText(e.target.value)} /></label>
      <div className="actions"><button type="submit" className="primary" disabled={disabled}>{label}</button><button type="button" disabled={disabled} onClick={() => setText(undefined)}>返回</button></div>
    </form>
  );
}
