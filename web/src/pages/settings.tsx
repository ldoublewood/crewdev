import { useState } from 'react';
import type { Me, Quota, Repository } from '../api.js';
import { useData } from '../hooks.js';
import { BroadAccessWarning, ErrorText, formatMoney } from '../ui.js';

export function SettingsPage({ me }: { me: Me }) {
  return (
    <>
      <h1>额度和仓库</h1>
      <Usage />
      <Repositories installUrl={me.installUrl} />
    </>
  );
}

function Usage() {
  const { data: quota, error } = useData<Quota>('/api/quota');
  return (
    <section>
      <h2>额度</h2>
      {quota && <p><strong>已用 {formatMoney(quota.used)} / {formatMoney(quota.limit)}</strong></p>}
      {quota && quota.used >= quota.limit && <p className="error">额度已用完。请联系管理员增加，之后可以从停下的地方继续。</p>}
      <p>模型费用由我们承担，不需要你提供 API 密钥。费用按每次模型调用估算，额度用完后会停止使用，不会自动恢复。</p>
      <p>你的代码会经过我们的后台，并发送给模型厂商。</p>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}

function Repositories({ installUrl }: { installUrl: string }) {
  const { data, error } = useData<Repository[]>('/api/repositories');
  const [agreed, setAgreed] = useState(false);
  return (
    <section>
      <h2>仓库</h2>
      <div className="caution">
        <p><strong>请只授权测试用的仓库。</strong></p>
        <p>授权后，我们的后台可以读写你选中的仓库。目前是试用阶段，请不要授权重要的仓库、公司的代码，或含有密码、密钥的仓库。</p>
        <p>在 GitHub 页面上选 <strong>Only select repositories</strong>，再选测试仓库，不要选 All repositories。</p>
      </div>
      {data && <BroadAccessWarning repositories={data} />}
      <p>任务完成后，只有你同意才会推送，而且只推送到新的分支。</p>
      {data?.length === 0 && <p>还没有授权任何仓库。先去 GitHub 选择，回来后刷新列表。</p>}
      {data && data.length > 0 && <ul className="rows">{data.map(repo => <li key={repo.id}><strong>{repo.fullName}</strong><span className="hint">{repo.private ? '私有' : '公开'}</span></li>)}</ul>}
      <label className="check"><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} />我明白，只会授权测试用的仓库</label>
      <div className="actions">
        {agreed ? <a className="button" href={installUrl} target="_blank" rel="noreferrer">在 GitHub 上选择仓库</a> : <button type="button" disabled>在 GitHub 上选择仓库</button>}
        <a className="button" href="/auth/login">刷新列表</a>
      </div>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}
