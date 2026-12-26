import type { CrewConfig } from './config/config.js';
import type { ExecutionEnvironment } from './execution/environment.js';
import type { TaskRepository } from './git/task-repository.js';
import type { TaskStore } from './store/task-store.js';

/**
 * 任务在哪里进行：本机目录，或者云端沙箱。引擎的流程不关心是哪一种。
 */
export interface WorkspaceBackend {
  /** 是否已经为任务建立过分支。 */
  hasRepository(store: TaskStore): boolean;
  /** 工作内容是否还在。清理之后只剩提交历史。 */
  hasFiles(store: TaskStore): boolean;
  /** 打开任务的分支，第一次调用时创建。中途被打断后重复调用是安全的。 */
  openRepository(store: TaskStore): Promise<TaskRepository>;
  openEnvironment(store: TaskStore, repository: TaskRepository, config: CrewConfig): Promise<ExecutionEnvironment>;
  /** 工作内容的编号。编号变了，说明之前未提交的改动已经不在了。 */
  workspaceId(store: TaskStore): string;
  /** 环境重建过时，给模型的说明。只返回一次。 */
  takeNotice?(store: TaskStore): string | undefined;
  /** 用户没有提交的改动数量，它们不会进入任务。 */
  countUncommitted(): Promise<number>;
  /** 任务结束后释放不再需要的资源，例如销毁沙箱。提交历史必须保留。 */
  release(store: TaskStore): Promise<void>;
  /** 删除工作内容和已安装的依赖，返回未提交改动的备份。 */
  clean(store: TaskStore): Promise<string | undefined>;
}
