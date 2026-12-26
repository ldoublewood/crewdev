import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from 'react';
import type { Role, TaskStatus } from './api.js';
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

export function formatTime(value: string): string {
  return new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
