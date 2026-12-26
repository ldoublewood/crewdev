import { useEffect, useState, type FormEvent } from 'react';
import { api, type ModelKey, type Repository, type TaskSummary } from '../api.js';
import { navigate, useAction, useData } from '../hooks.js';
import { ErrorText, formatTime, isFinished, Link, Status } from '../ui.js';

const REFRESH_MS = 5000;
/** 上次使用的模型和仓库，只保存在这台电脑上。 */
const LAST = 'last-choice';

export function TasksPage({ pricedModels }: { pricedModels: string[] }) {
  const { data: tasks, error, reload } = useData<TaskSummary[]>('/api/tasks');
  const active = tasks?.some(task => !isFinished(task.status));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => document.visibilityState === 'visible' && void reload(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, reload]);
  return (
    <>
      <NewTask pricedModels={pricedModels} />
      <h2>任务</h2>
      <ErrorText>{error}</ErrorText>
      {tasks?.length === 0 && <p>还没有任务。在上面写下第一个需求。</p>}
      {tasks && tasks.length > 0 && (
        <ul className="rows tasks">
          {/* 等你处理的排在最前面 */}
          {[...tasks].sort((a, b) => Number(b.status === 'waiting') - Number(a.status === 'waiting')).map(task => (
            <li key={task.id} className={task.status === 'waiting' && !task.cancelRequested ? 'mine' : undefined}>
              <Link href={`/tasks/${task.id}`}>{task.request}</Link>
              <Status status={task.status} cancelling={task.cancelRequested} />
              <span className="hint">{task.repository}，{formatTime(task.createdAt)}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function NewTask({ pricedModels }: { pricedModels: string[] }) {
  const { data: repositories } = useData<Repository[]>('/api/repositories');
  const { data: keys } = useData<ModelKey[]>('/api/model-keys');
  const last = JSON.parse(localStorage.getItem(LAST) ?? '{}') as { repositoryId?: string; model?: string };
  const [request, setRequest] = useState('');
  const [repositoryId, setRepositoryId] = useState(last.repositoryId ?? '');
  const [model, setModel] = useState(last.model ?? 'deepseek/deepseek-v4-flash');
  const [full, setFull] = useState(false);
  const [maxCost, setMaxCost] = useState('1');
  const { busy, error, run } = useAction();
  if (!repositories || !keys) return null;
  if (repositories.length === 0 || keys.length === 0) {
    return (
      <div className="your-turn">
        <h1>开始之前</h1>
        <ul>
          {keys.length === 0 && <li>填写一个模型厂商的 API 密钥</li>}
          {repositories.length === 0 && <li>授权至少一个 GitHub 仓库</li>}
        </ul>
        <div className="actions"><Link className="button primary" href="/settings">去设置</Link></div>
      </div>
    );
  }
  const selected = repositories.some(r => r.id === repositoryId) ? repositoryId : repositories.length === 1 ? repositories[0]!.id : '';
  const priced = pricedModels.includes(model);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const budget = { maxCost: priced && maxCost ? Number(maxCost) : null, maxTokens: 2_000_000 };
      const { id } = await api<{ id: string }>('POST', '/api/tasks', { repositoryId: selected, request, model, mode: full ? 'full' : 'lite', budget });
      localStorage.setItem(LAST, JSON.stringify({ repositoryId: selected, model }));
      navigate(`/tasks/${id}`);
    });
  };
  return (
    <form className="new-task" onSubmit={submit}>
      <h1><label htmlFor="request">要做什么？</label></h1>
      <textarea id="request" required rows={4} maxLength={20_000} value={request} onChange={e => setRequest(e.target.value)} placeholder="例如：导出 CSV 时，金额列保留两位小数，并补上测试" />
      <div className="inline-form">
        <label>仓库<select required value={selected} onChange={e => setRepositoryId(e.target.value)}>{!selected && <option value="">请选择</option>}{repositories.map(r => <option key={r.id} value={r.id}>{r.fullName}</option>)}</select></label>
        <label className="grow">模型（厂商/型号）<input required pattern="[a-z0-9\-]+/[\w.:\-]+" value={model} onChange={e => setModel(e.target.value)} /></label>
        <label>费用上限（美元）<input type="number" min="0.01" step="0.01" disabled={!priced} value={priced ? maxCost : ''} onChange={e => setMaxCost(e.target.value)} placeholder={priced ? '不限' : '无法限制'} /></label>
        <button type="submit" className="primary" disabled={busy}>开始任务</button>
      </div>
      <label className="check"><input type="checkbox" checked={full} onChange={e => setFull(e.target.checked)} />加入架构师，动手前先确认方案（费用约两倍，适合较大的改动）</label>
      {!priced && <p className="hint">我们不知道这个模型的价格，所以不能按费用限制，只会在用到 200 万 token 时停下来问你。</p>}
      <p className="hint">云端从 GitHub 上的默认分支开始，看不到你本机没有推送的改动。</p>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}
