import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, type LogEntry, type Task } from './api.js';

/** 读取一份数据。path 变化或调用 reload 时重新读取。 */
export function useData<T>(path: string | undefined) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const load = useCallback(async () => {
    if (!path) return;
    try {
      setState({ data: await api<T>('GET', path) });
    } catch (error) {
      setState({ error: (error as Error).message });
    }
  }, [path]);
  useEffect(() => void load(), [load]);
  return { ...state, reload: load };
}

/** 执行一个操作：进行中时禁用按钮，失败时显示原因。 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** 实时跟踪任务。断线后浏览器会带上最后的序号自动重连，由服务器补齐漏掉的部分。 */
export function useTask(id: string) {
  const [task, setTask] = useState<Task>();
  const [log, setLog] = useState<LogEntry[]>([]);
  const [connection, setConnection] = useState<'ok' | 'reconnecting' | 'closed'>('ok');
  useEffect(() => {
    setTask(undefined);
    setLog([]);
    const source = new EventSource(`/api/tasks/${encodeURIComponent(id)}/stream`);
    // 先攒一批再更新界面，补齐大量历史时不会卡顿。
    let batch: LogEntry[] = [];
    let timer: number | undefined;
    source.addEventListener('log', message => {
      batch.push(JSON.parse(message.data as string) as LogEntry);
      timer ??= window.setTimeout(() => {
        const added = batch;
        batch = [];
        timer = undefined;
        setLog(current => [...current, ...added.filter(entry => entry.seq > (current.at(-1)?.seq ?? 0))]);
      }, 50);
    });
    source.addEventListener('task', message => setTask(JSON.parse(message.data as string) as Task));
    source.onopen = () => setConnection('ok');
    source.onerror = () => setConnection(source.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
    return () => {
      source.close();
      window.clearTimeout(timer);
    };
  }, [id]);
  return { task, log, connection };
}

export function navigate(path: string): void {
  history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
  window.scrollTo(0, 0);
}

export function useLocation(): URL {
  const [href, setHref] = useState(location.href);
  useEffect(() => {
    const update = () => setHref(location.href);
    window.addEventListener('popstate', update);
    return () => window.removeEventListener('popstate', update);
  }, []);
  return new URL(href);
}
