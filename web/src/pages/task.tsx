import { useState } from 'react';
import { EMPTY_COMMIT } from '../../../src/engine/git/empty-commit.js';
import { api, type Report, type Task } from '../api.js';
import { useAction, useData, useTask } from '../hooks.js';
import { PromptPanel } from '../prompt-panel.js';
import { ReportView } from '../report-view.js';
import { Timeline } from '../timeline.js';
import { ErrorText, isFinished, Status } from '../ui.js';

export function TaskPage({ id }: { id: string }) {
  const { task, log, connection } = useTask(id);
  const { busy, error, run } = useAction();
  if (!task) return connection === 'closed' ? <><h1>打不开这个任务</h1><p>它可能不存在，或者登录已过期。请刷新页面重试。</p></> : <p className="hint">正在读取……</p>;
  const usage = log.findLast(entry => entry.type === 'usage');
  const cancel = () => {
    if (confirm('取消这个任务？沙箱会被销毁，没有提交的改动会丢失，已有记录会保留。')) void run(() => api('POST', `/api/tasks/${id}/cancel`));
  };
  return (
    <>
      <div className="task-head">
        <h1>{task.request}</h1>
        <p>
          <Status status={task.status} cancelling={task.cancelRequested} />
          <span>{task.repository}</span>
          {usage?.type === 'usage' && <span>已用 {usage.totalTokens.toLocaleString()} token，{usage.totalCost === undefined ? '费用未知' : `约 ${usage.totalCost.toFixed(4)} 美元（以厂商账单为准）`}</span>}
          {!isFinished(task.status) && !task.cancelRequested && <button type="button" className="quiet" disabled={busy} onClick={cancel}>取消任务</button>}
        </p>
        <ErrorText>{error}</ErrorText>
        {connection === 'reconnecting' && <p className="hint" role="status">连接断开了，正在重连。任务不受影响。</p>}
        {connection === 'closed' && <p className="error" role="alert">实时更新已停止，请刷新页面。任务不受影响。</p>}
      </div>
      {!task.cancelRequested && task.prompts.map(prompt => <PromptPanel key={prompt.id} taskId={id} prompt={prompt} />)}
      {task.status === 'failed' && <div className="failed"><h2>任务失败了</h2><p>{task.error}</p></div>}
      {task.status === 'completed' && <Result task={task} />}
      <h2>过程</h2>
      <Timeline log={log} live={task.status === 'running' || task.status === 'preparing'} />
    </>
  );
}

function Result({ task }: { task: Task }) {
  const { data: report, error } = useData<Report>(`/api/tasks/${task.id}/report.json`);
  if (!report) return <ErrorText>{error}</ErrorText>;
  return (
    <>
      <ReportView report={report} taskId={task.id} />
      <Publish task={task} report={report} />
    </>
  );
}

function Publish({ task, report }: { task: Task; report: Report }) {
  const { busy, error, run } = useAction();
  const [sent, setSent] = useState(false);
  const { publication } = task;
  if (publication?.status === 'published') {
    return <div className="published"><h2>已创建合并请求</h2><p><a href={publication.url!} target="_blank" rel="noreferrer">在 GitHub 上查看 #{publication.number}</a>。是否合并由你决定。</p></div>;
  }
  if (report.base === report.head) return null;
  if (publication?.status === 'pending' || (sent && !publication)) return <div className="published"><h2>正在推送</h2><p role="status">正在推送分支并创建合并请求……</p></div>;
  const workflow = report.automationFiles.some(path => path.startsWith('.github/workflows/'));
  if (workflow) {
    return <div className="your-turn"><h2>这次改动需要你自己应用</h2><p>改动包含 GitHub Actions 配置，它能接触到仓库的密钥，所以我们没有申请修改它的权限。请下载上面的补丁，检查后自己应用。</p></div>;
  }
  return (
    <div className="your-turn">
      <h2>推送到 GitHub？</h2>
      <p>会推送新分支 <code>{report.branch}</code> 并创建合并请求，{report.base === EMPTY_COMMIT ? '不会自动合并。仓库在任务开始时是空的，如果现在还没有主分支，会先建立一个（只有一个空提交，不含任何文件）。' : '不会改动主分支，也不会自动合并。'}验收结果和改动说明会写进合并请求，能访问仓库的人都看得到。</p>
      {publication?.status === 'failed' && <ErrorText>上次推送失败：{publication.error}</ErrorText>}
      {report.conclusion.verdict !== 'merge' && <p><strong>报告的结论不是“建议合并”，请先看完上面的问题。</strong></p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
          await api('POST', `/api/tasks/${task.id}/publish`, { head: report.head });
          setSent(true);
        })}>推送并创建合并请求</button>
      </div>
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
