import { useEffect, useState, type FormEvent } from 'react';
import { api, type Me, type Quota, type Repository, type TaskSummary } from '../api.js';
import { navigate, useAction, useData } from '../hooks.js';
import { BroadAccessWarning, ErrorText, formatMoney, formatTime, isFinished, Link, Status } from '../ui.js';

const REFRESH_MS = 5000;
/** 上次使用的模型和仓库，只保存在这台电脑上。 */
const LAST = 'last-choice';
/** 模拟模型只会完成这一个需求。 */
const DEMO = { model: 'demo/scripted', request: '给 slugify 增加可选参数 maxLength：结果超过这个长度时截断，并且不能以连字符结尾。不传时行为不变。' };

export function TasksPage({ me }: { me: Me }) {
  const { data: tasks, error, reload } = useData<TaskSummary[]>('/api/tasks');
  const { data: quota, reload: reloadQuota } = useData<Quota>('/api/quota');
  const active = tasks?.some(task => !isFinished(task.status));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void reload();
      void reloadQuota();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, reload, reloadQuota]);
  return (
    <>
      <NewTask me={me} quota={quota} />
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

function NewTask({ me, quota }: { me: Me; quota?: Quota }) {
  const { data: repositories } = useData<Repository[]>('/api/repositories');
  const last = JSON.parse(localStorage.getItem(LAST) ?? '{}') as { repositoryId?: string; model?: string };
  const [request, setRequest] = useState(me.demo ? DEMO.request : '');
  const [repositoryId, setRepositoryId] = useState(last.repositoryId ?? '');
  const [model, setModel] = useState(last.model && me.models.includes(last.model) ? last.model : me.demo ? DEMO.model : (me.models[0] ?? ''));
  const [full, setFull] = useState(false);
  const [maxCost, setMaxCost] = useState('1');
  const { busy, error, run } = useAction();
  if (!repositories || !quota) return null;
  if (me.models.length === 0) return <div className="your-turn"><h1>暂时不能新建任务</h1><p>管理员还没有配置模型。</p></div>;
  if (quota.used >= quota.limit) {
    return <div className="your-turn"><h1>额度已用完</h1><p>已用 {formatMoney(quota.used)} / {formatMoney(quota.limit)}。请联系管理员增加额度。已完成的任务仍然可以查看和推送。</p></div>;
  }
  if (repositories.length === 0) {
    return (
      <div className="your-turn">
        <h1>开始之前</h1>
        <p>授权一个 GitHub 仓库。请只选择测试用的仓库，不要授权重要的仓库或公司的代码。</p>
        <div className="actions"><Link className="button primary" href="/settings">去设置</Link></div>
      </div>
    );
  }
  const selected = repositories.some(r => r.id === repositoryId) ? repositoryId : repositories.length === 1 ? repositories[0]!.id : '';
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const budget = { maxCost: maxCost ? Number(maxCost) : null, maxTokens: 2_000_000 };
      const { id } = await api<{ id: string }>('POST', '/api/tasks', { repositoryId: selected, request, model, mode: full ? 'full' : 'lite', budget });
      localStorage.setItem(LAST, JSON.stringify({ repositoryId: selected, model }));
      navigate(`/tasks/${id}`);
    });
  };
  return (
    <form className="new-task" onSubmit={submit}>
      <BroadAccessWarning repositories={repositories} />
      <h1><label htmlFor="request">要做什么？</label></h1>
      <textarea id="request" required rows={4} maxLength={20_000} value={request} onChange={e => setRequest(e.target.value)} placeholder="例如：导出 CSV 时，金额列保留两位小数，并补上测试" />
      <div className="inline-form">
        <label>仓库<select required value={selected} onChange={e => setRepositoryId(e.target.value)}>{!selected && <option value="">请选择</option>}{repositories.map(r => <option key={r.id} value={r.id}>{r.fullName}</option>)}</select></label>
        <label className="grow">模型<select required value={model} onChange={e => setModel(e.target.value)}>{me.models.map(name => <option key={name}>{name}</option>)}</select></label>
        <label>这个任务的费用上限（美元）<input type="number" min="0.01" step="0.01" value={maxCost} onChange={e => setMaxCost(e.target.value)} placeholder="不限" /></label>
        <button type="submit" className="primary" disabled={busy}>开始任务</button>
      </div>
      <label className="check"><input type="checkbox" checked={full} onChange={e => setFull(e.target.checked)} />加入架构师，动手前先确认方案（费用约两倍，适合较大的改动）</label>
      {me.demo && model === DEMO.model && <p className="hint">模拟模型不理解需求，写什么都只会完成上面这一件事，不花钱。{me.models.length > 1 && '想看真实效果，请选择其他模型。'}</p>}
      <p className="hint">你的额度：已用 {formatMoney(quota.used)} / {formatMoney(quota.limit)}。</p>
      <p className="hint">云端从 GitHub 上的默认分支开始，看不到你本机没有推送的改动。</p>
      <ErrorText>{error}</ErrorText>
    </form>
  );
}
