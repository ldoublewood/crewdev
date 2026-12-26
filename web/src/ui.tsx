import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from 'react';
import type { Repository, Role, TaskStatus } from './api.js';
import { navigate } from './hooks.js';

export const ROLE_NAMES: Record<Role, string> = { productManager: '产品经理', architect: '架构师', engineer: '工程师', tester: '测试员' };
export const STATUS_NAMES: Record<TaskStatus, string> = { queued: '排队中', preparing: '准备环境', running: '运行中', waiting: '轮到你了', completed: '已完成', failed: '失败', cancelled: '已取消' };
export const isFinished = (status: TaskStatus) => status === 'completed' || status === 'failed' || status === 'cancelled';

/** 站内链接。按住 Ctrl 等键时仍由浏览器处理，可以在新标签页打开。 */
export function Link({ href, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const onClick = (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    navigate(href);
  };
  return <a href={href} onClick={onClick} {...rest} />;
}

export function Status({ status, cancelling }: { status: TaskStatus; cancelling?: boolean }) {
  return <span className={`status status-${status}`}>{cancelling && !isFinished(status) ? '正在取消' : STATUS_NAMES[status]}</span>;
}

export function ErrorText({ children }: { children: ReactNode }) {
  return children ? <p className="error" role="alert">{children}</p> : null;
}

/** 用户授权了账号下的全部仓库时一直提醒，直到他缩小范围并刷新列表。 */
export function BroadAccessWarning({ repositories }: { repositories: Repository[] }) {
  const owners = [...new Set(repositories.filter(r => r.allGranted).map(r => r.fullName.split('/')[0]!))];
  if (owners.length === 0) return null;
  return <p className="error" role="alert">你把 {owners.join('、')} 的全部仓库都授权给了我们，包括以后新建的。建议改成只选测试仓库：在“<Link href="/settings">额度和仓库</Link>”页面打开 GitHub，选 Only select repositories，保存后回来点“刷新列表”。</p>;
}

/** 已用金额通常不到一美分，所以小额多显示两位。 */
export function formatMoney(value: number): string {
  return `$${value.toFixed(value > 0 && value < 0.1 ? 4 : 2)}`;
}

export function formatTime(value: string): string {
  return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
