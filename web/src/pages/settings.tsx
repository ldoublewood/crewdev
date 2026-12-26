import { useState, type FormEvent } from 'react';
import { api, type Me, type ModelKey, type Repository } from '../api.js';
import { useAction, useData } from '../hooks.js';
import { ErrorText, formatTime } from '../ui.js';

export function SettingsPage({ me }: { me: Me }) {
  return (
    <>
      <h1>密钥和仓库</h1>
      <Keys providers={me.providers} />
      <Repositories installUrl={me.installUrl} />
    </>
  );
}

function Keys({ providers }: { providers: string[] }) {
  const { data: keys, error: loadError, reload } = useData<ModelKey[]>('/api/model-keys');
  const [provider, setProvider] = useState(providers[0]!);
  const [key, setKey] = useState('');
  const { busy, error, run } = useAction();
  const save = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      await api('PUT', `/api/model-keys/${provider}`, { key });
      setKey('');
      await reload();
    });
  };
  const remove = (name: string) => {
    if (!confirm(`删除 ${name} 的密钥？使用它的任务会停下来等你重新填写。`)) return;
    void run(async () => {
      await api('DELETE', `/api/model-keys/${name}`);
      await reload();
    });
  };
  return (
    <section>
      <h2>模型密钥</h2>
      <p>模型费用由厂商直接向你收取。密钥加密保存，只在后台调用模型时使用，不会进入运行代码的沙箱。你的代码会发送给所选的模型厂商。</p>
      {keys && keys.length > 0 && (
        <ul className="rows">
          {keys.map(item => (
            <li key={item.provider}>
              <strong>{item.provider}</strong>
              <span>末尾 <code>{item.hint}</code></span>
              <span className="hint">{formatTime(item.updatedAt)} 更新</span>
              <button type="button" className="quiet" disabled={busy} onClick={() => remove(item.provider)}>删除</button>
            </li>
          ))}
        </ul>
      )}
      <form className="inline-form" onSubmit={save}>
        <label>厂商<select value={provider} onChange={e => setProvider(e.target.value)}>{providers.map(name => <option key={name}>{name}</option>)}</select></label>
        <label className="grow">API 密钥<input type="password" autoComplete="off" required minLength={20} value={key} onChange={e => setKey(e.target.value)} /></label>
        <button type="submit" disabled={busy}>{keys?.some(item => item.provider === provider) ? '更换密钥' : '保存密钥'}</button>
      </form>
      <ErrorText>{error ?? loadError}</ErrorText>
    </section>
  );
}

function Repositories({ installUrl }: { installUrl: string }) {
  const { data, error } = useData<Repository[]>('/api/repositories');
  return (
    <section>
      <h2>仓库</h2>
      <p>只能使用你在 GitHub 上授权过的仓库。任务完成后，只有你同意才会推送，而且只推送到新的分支。</p>
      {data?.length === 0 && <p>还没有授权任何仓库。先去 GitHub 选择，回来后刷新列表。</p>}
      {data && data.length > 0 && <ul className="rows">{data.map(repo => <li key={repo.id}><strong>{repo.fullName}</strong><span className="hint">{repo.private ? '私有' : '公开'}</span></li>)}</ul>}
      <div className="actions">
        <a className="button" href={installUrl} target="_blank" rel="noreferrer">在 GitHub 上选择仓库</a>
        <a className="button" href="/auth/login">刷新列表</a>
      </div>
      <ErrorText>{error}</ErrorText>
    </section>
  );
}
