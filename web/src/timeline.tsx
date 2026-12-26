import type { ReactNode } from 'react';
import type { LogEntry, Role } from './api.js';
import { ROLE_NAMES } from './ui.js';

/** 一班：某个角色连续工作的一段。owner 为空时是程序自己在做，例如复核。 */
interface Shift {
  key: number;
  owner: Role | undefined;
  from: string;
  to: string;
  open: boolean;
  entries: LogEntry[];
}

/** 把事件按“谁在工作”分段。只看事件本身，因此刷新页面后结果相同。 */
export function toShifts(log: LogEntry[]): Shift[] {
  const shifts: Shift[] = [];
  let role: Role | undefined;
  const steps = new Set<string>();
  for (const entry of log) {
    if (entry.type === 'usage') continue;
    // 每次等待用户之后都会重新打开沙箱、重新进入同一步，只显示第一次。
    const step = entry.type === 'environment_ready' ? 'environment' : entry.type === 'step_started' ? entry.step : undefined;
    if (step && steps.has(step)) continue;
    if (step) steps.add(step);
    if (entry.type === 'role_started') role = entry.role;
    const last = shifts.at(-1);
    // 交出的文档和随后的提问，算作刚下班的那个角色的成果。
    if (last?.owner && !role && (entry.type === 'document_saved' || entry.type === 'waiting_for_user')) {
      last.entries.push(entry);
      continue;
    }
    // 中断后恢复会再次出现 role_started，仍算同一班。
    if (last && last.owner === role && last.open) {
      last.entries.push(entry);
      last.to = entry.at;
    } else shifts.push({ key: entry.seq, owner: role, from: entry.at, to: entry.at, open: true, entries: [entry] });
    if (entry.type === 'role_finished') {
      shifts.at(-1)!.open = false;
      role = undefined;
    }
  }
  return shifts;
}

export function Timeline({ log, live }: { log: LogEntry[]; live: boolean }) {
  const shifts = toShifts(log);
  if (shifts.length === 0) return <p className="hint">还没有开始。轮到这个任务时，这里会显示每一步。</p>;
  return (
    <ol className="timeline">
      {shifts.map((shift, i) => {
        const working = live && i === shifts.length - 1;
        const lines = shift.entries.map(entry => ({ entry, text: describe(entry) })).filter(line => line.text !== null);
        if (lines.length === 0 && !shift.owner) return null;
        return (
          <li key={shift.key} className={`shift ${shift.owner ? `role-${shift.owner}` : 'program'} ${working ? 'working' : ''}`}>
            <h3>{shift.owner ? ROLE_NAMES[shift.owner] : '程序'}<span className="hint">{working ? '正在工作' : duration(shift)}</span></h3>
            {lines.length > 0 && <ul>{lines.map(({ entry, text }) => <li key={entry.seq}>{text}</li>)}</ul>}
          </li>
        );
      })}
    </ol>
  );
}

function duration({ from, to }: Shift): string {
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  return seconds < 1 ? '' : seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

const DOCUMENTS = { requirements: '需求文档', design: '设计文档', implementation: '实现说明', verification: '验证结果' };

/** 一条事件的说明。返回 null 表示不需要单独显示。 */
function describe(e: LogEntry): ReactNode {
  switch (e.type) {
    case 'task_created':
      return '任务已创建';
    case 'worktree_ready':
      return <>建立分支 <code>{e.branch}</code></>;
    case 'environment_ready':
      return '沙箱已就绪，默认不能联网';
    case 'role_retry':
      return `交付不合格，第 ${e.attempt} 次重做：${e.reason}`;
    case 'step_started':
      return `开始 ${e.step} ${e.title}`;
    case 'step_committed':
      return e.commit ? <>{e.step} 已提交 <code>{e.commit.slice(0, 10)}</code></> : `${e.step} 不需要改动`;
    case 'file_changed':
      return <>修改 <code>{e.path}</code></>;
    case 'changes_set_aside':
      return e.reason === 'tester' ? '测试员产生的文件改动已移出分支，存为备份' : '上次未完成的改动已存为备份';
    case 'rework_started':
      return `第 ${e.round} 次返工：${e.criteria.join('、')}`;
    case 'recheck_started':
      return '在最终提交上重新执行测试员引用的命令';
    case 'review_finished':
      return `核对结果：通过 ${e.passed}，失败 ${e.failed}，未验证 ${e.unverified}${e.disputed ? `，标准有争议 ${e.disputed}` : ''}${e.defects ? `，其他缺陷 ${e.defects}` : ''}`;
    case 'budget_warning':
      return '用量已达到上限的 80%';
    case 'budget_exceeded':
      return '用量达到上限，等你决定';
    case 'approval_requested':
      return <>等你同意：<code>{e.request.command}</code></>;
    case 'command_finished':
      return <><span className={e.exitCode === 0 ? 'exit ok' : 'exit bad'}>退出码 {e.exitCode}</span> <code>{e.command}</code></>;
    case 'command_blocked':
      return <>没有执行 <code>{e.command}</code>：{e.reasons.join('；')}</>;
    case 'document_saved':
      return `${DOCUMENTS[e.name]}已完成`;
    case 'waiting_for_user':
      return e.prompt.kind === 'questions' ? '等你回答问题' : '等你确认';
    case 'task_resumed':
      return '后台重启过，已从中断处继续';
    case 'task_interrupted':
      return e.error ? `停下来了：${e.error}` : '后台正在重启，进度已保存';
    case 'task_finished':
      return { completed: '任务完成', rejected: '你放弃了任务', failed: `任务失败${e.error ? `：${e.error}` : ''}`, cancelled: '任务已取消' }[e.status];
    default:
      return null;
  }
}
