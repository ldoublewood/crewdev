import { useState } from 'react';
import { api } from '../api.js';
import { useAction } from '../hooks.js';
import { ErrorText } from '../ui.js';

export function DevicePage({ code }: { code: string }) {
  const [done, setDone] = useState(false);
  const { busy, error, run } = useAction();
  if (done) return <><h1>命令行已登录</h1><p>可以关闭这个页面，回到终端。</p></>;
  return (
    <div className="your-turn narrow">
      <h1>允许命令行登录你的账号？</h1>
      <p className="device-code">{code || '缺少代码'}</p>
      <p>请核对终端里显示的是同一个代码。如果你没有在运行 <code>crewdev login</code>，或者这个链接是别人发给你的，请直接关闭页面。</p>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !code} onClick={() => void run(async () => {
          await api('POST', '/api/device/approve', { userCode: code });
          setDone(true);
        })}>代码一致，允许登录</button>
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
