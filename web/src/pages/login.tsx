import type { FormEvent } from 'react';
import { useData } from '../hooks.js';

const CREW = [
  ['productManager', '产品经理', '把需求写成可以检查的验收标准'],
  ['architect', '架构师', '需要时先给出方案'],
  ['engineer', '工程师', '在隔离的环境里改代码、跑测试'],
  ['tester', '测试员', '逐条验证，程序再亲自重跑一遍'],
] as const;

const REFUSED: Record<string, string> = {
  closed: '目前不接受新用户。',
  'invite-required': '这个 GitHub 账号还没有注册。请填写邀请码，再重新登录。',
  'invite-invalid': '邀请码不正确、已过期或已经被使用。请检查后重试，或向邀请你的人要一个新的。',
};

export function LoginPage() {
  const { data: options } = useData<{ needsInvite: boolean }>('/auth/options');
  const query = new URLSearchParams(location.search);
  const refused = REFUSED[query.get('refused') ?? ''];
  // 用脚本跳转：页面的安全策略不允许表单提交后转到 GitHub。
  const logIn = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const invite = String(new FormData(event.currentTarget).get('invite') ?? '').trim();
    location.href = `/auth/login${invite ? `?${new URLSearchParams({ invite })}` : ''}`;
  };
  return (
    <main className="login">
      <h1>交给他们，关上电脑。</h1>
      <p className="lead">写下需求，四个 AI 角色在云端接力完成。需要你决定时会停下来等你，最后交回一个分支和一份有证据的验收报告。</p>
      <ol className="crew">
        {CREW.map(([role, name, duty]) => <li key={role} className={`role-${role}`}><strong>{name}</strong><span>{duty}</span></li>)}
      </ol>
      {refused && <p className="error" role="alert">{refused}</p>}
      <form className="inline-form" onSubmit={logIn}>
        {options?.needsInvite && (
          <label>邀请码（第一次使用时填写）
            <input name="invite" autoComplete="off" spellCheck={false} maxLength={40} placeholder="XXXX-XXXX-XXXX" defaultValue={query.get('invite') ?? ''} />
          </label>
        )}
        <button type="submit" className="primary">用 GitHub 登录</button>
      </form>
      <p className="hint">{options?.needsInvite && '已经注册过的，直接登录即可。'}模型费用由我们承担，每人有固定的额度，不需要提供你自己的 API 密钥。</p>
    </main>
  );
}
