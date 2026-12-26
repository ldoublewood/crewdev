const CREW = [
  ['productManager', '产品经理', '把需求写成可以检查的验收标准'],
  ['architect', '架构师', '需要时先给出方案'],
  ['engineer', '工程师', '在隔离的环境里改代码、跑测试'],
  ['tester', '测试员', '逐条验证，程序再亲自重跑一遍'],
] as const;

export function LoginPage() {
  return (
    <main className="login">
      <h1>交给他们，关上电脑。</h1>
      <p className="lead">写下需求，四个 AI 角色在云端接力完成。需要你决定时会停下来等你，最后交回一个分支和一份有证据的验收报告。</p>
      <ol className="crew">
        {CREW.map(([role, name, duty]) => <li key={role} className={`role-${role}`}><strong>{name}</strong><span>{duty}</span></li>)}
      </ol>
      <a className="button primary" href="/auth/login">用 GitHub 登录</a>
      <p className="hint">目前只对受邀用户开放。模型费用由你自己的 API 密钥支付。</p>
    </main>
  );
}
