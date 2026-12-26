import { useEffect, useState } from 'react';
import { api, ApiError, type Me } from './api.js';
import { useLocation } from './hooks.js';
import { DevicePage } from './pages/device.js';
import { LoginPage } from './pages/login.js';
import { SettingsPage } from './pages/settings.js';
import { TaskPage } from './pages/task.js';
import { TasksPage } from './pages/tasks.js';
import { ErrorText, Link } from './ui.js';

/** 登录前想打开的页面，登录后回到那里。 */
const RETURN_TO = 'return-to';

export function App() {
  const url = useLocation();
  const [me, setMe] = useState<Me | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    api<Me>('GET', '/api/me').then(
      value => {
        const back = sessionStorage.getItem(RETURN_TO);
        sessionStorage.removeItem(RETURN_TO);
        // 只接受站内的页面地址。
        if (back?.startsWith('/') && !back.startsWith('//') && location.pathname === '/') history.replaceState(null, '', back);
        window.dispatchEvent(new PopStateEvent('popstate'));
        setMe(value);
      },
      (caught: ApiError) => {
        if (caught.status !== 401) return setError(caught.message);
        if (location.pathname !== '/') sessionStorage.setItem(RETURN_TO, location.pathname + location.search);
        setMe(null);
      },
    );
  }, []);

  if (error) return <main className="page"><ErrorText>{error}</ErrorText></main>;
  if (me === undefined) return null;
  if (me === null) return <LoginPage />;
  const logOut = async () => {
    await api('POST', '/auth/logout');
    location.href = '/';
  };
  return (
    <>
      <header className="top">
        <Link href="/" className="brand"><img src="/icon.svg" alt="" width="20" height="20" />crewdev</Link>
        <nav>
          <Link href="/" aria-current={url.pathname === '/' ? 'page' : undefined}>任务</Link>
          <Link href="/settings" aria-current={url.pathname === '/settings' ? 'page' : undefined}>密钥和仓库</Link>
        </nav>
        <span className="who">{me.login}<button type="button" className="quiet" onClick={() => void logOut()}>退出</button></span>
      </header>
      {me.demo && <p className="demo-banner">演示模式：GitHub 是本机模拟的，模拟模型的回答是预先写好的。沙箱、测试、提交和程序复核都是真实执行的。</p>}
      <main className="page"><Page url={url} me={me} /></main>
    </>
  );
}

function Page({ url, me }: { url: URL; me: Me }) {
  const taskId = url.pathname.match(/^\/tasks\/([\w-]+)$/)?.[1];
  if (taskId) return <TaskPage key={taskId} id={taskId} />;
  if (url.pathname === '/') return <TasksPage me={me} />;
  if (url.pathname === '/settings') return <SettingsPage me={me} />;
  if (url.pathname === '/device') return <DevicePage code={url.searchParams.get('code') ?? ''} />;
  return <><h1>没有这个页面</h1><p><Link href="/">回到任务列表</Link></p></>;
}
