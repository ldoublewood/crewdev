import type { CrewErrorCode, DocumentName, Role } from '../engine/index.js';
import { PRODUCT } from '../product.js';

const { name } = PRODUCT;

const zh = {
  usage: `用法：
  ${name} init                  初始化配置
  ${name} run "需求描述"         开始任务
  ${name} status                查看任务列表和进度
  ${name} resume <任务ID>        继续中断的任务`,
  configCreated: (path: string) => `已创建配置：${path}`,
  notSandbox: '注意：本工具直接在你的电脑上运行，不是真正的沙箱。请只在你信任的仓库中使用。',
  demoNotice: '当前是里程碑 2：只有模拟模型，用来体验流程，不会修改代码，也不产生费用。',
  roles: { productManager: '产品经理', architect: '架构师', engineer: '工程师', tester: '测试员' } satisfies Record<Role, string>,
  documents: { requirements: '需求文档', design: '设计文档', implementation: '实现说明', verification: '验证结果' } satisfies Record<DocumentName, string>,
  statuses: { running: '进行中', waiting: '等待你回答', interrupted: '已中断，可继续', completed: '流程已走完', rejected: '已放弃', failed: '失败' },
  taskCreated: (id: string) => `任务 ${id}`,
  working: (role: string, model: string) => `${role} 正在工作（${model}）`,
  retry: (role: string, attempt: number, reason: string) => `${role} 的交付不合格，第 ${attempt} 次重做：${reason}`,
  saved: (doc: string, path: string) => `${doc}已保存：${path}`,
  tokens: (n: number) => `已用 ${n} token`,
  noTasks: '还没有任务。',
  goal: '目标',
  scope: '范围',
  outOfScope: '不做什么',
  criteria: '验收标准',
  approach: '方案',
  files: '涉及的文件',
  tasks: '任务列表',
  risks: '风险',
  questionsTitle: '产品经理有几个问题',
  confirmRequirements: '确认点一：需求和验收标准是否正确？',
  confirmDesign: '确认点二：是否同意这个方案？',
  approve: '同意，继续',
  revise: '提修改意见，让它重做',
  edit: '在编辑器里直接修改',
  reject: '放弃这个任务',
  feedback: '你的修改意见',
  required: '不能为空',
  editorFailed: (reason: string) => `没有采用修改：${reason}`,
  paused: (id: string) => `进度已保存。继续：${name} resume ${id}`,
  needsTerminal: '需要你回答问题，但当前不是交互式终端。',
  completed: '流程已走完。',
  nothingVerified: '所有验收标准均为「未验证」：这个版本不会执行命令，也没有修改代码。验收报告将在里程碑 4 提供。',
  rejected: '任务已放弃。',
  failed: (reason: string) => `任务失败：${reason}`,
  unexpected: '意外错误',
  errors: {
    NOT_A_GIT_REPO: '当前目录不在 Git 仓库里',
    CONFIG_MISSING: `还没有配置，请先运行 ${name} init`,
    CONFIG_INVALID: '配置文件有错误',
    CONFIG_EXISTS: '配置文件已经存在，没有覆盖',
    MODEL_UNSUPPORTED: '这个版本只支持模拟模型 demo/scripted，真实模型将在里程碑 3 接入',
    EMPTY_REQUEST: '需求描述不能为空',
    TASK_NOT_FOUND: '找不到这个任务',
    TASK_LOCKED: '另一个终端正在处理这个任务',
    TASK_NOT_RESUMABLE: '这个任务已经结束，不能继续',
    STALE_PROMPT: '这个问题已经被回答过了',
    INVALID_RESPONSE: '回答不符合要求',
    ROLE_FAILED: '角色没有交出合格的文档',
    STORE_CORRUPT: '任务数据损坏',
  } satisfies Record<CrewErrorCode, string>,
};

export type Messages = typeof zh;

const en: Messages = {
  usage: `Usage:
  ${name} init                  create the configuration
  ${name} run "request"         start a task
  ${name} status                list tasks and progress
  ${name} resume <task-id>      continue an interrupted task`,
  configCreated: path => `Created ${path}`,
  notSandbox: 'Note: this tool runs directly on your machine and is not a real sandbox. Use it only in repositories you trust.',
  demoNotice: 'Milestone 2: scripted demo model only. No code is changed and nothing is charged.',
  roles: { productManager: 'Product manager', architect: 'Architect', engineer: 'Engineer', tester: 'Tester' },
  documents: { requirements: 'Requirements', design: 'Design', implementation: 'Implementation notes', verification: 'Verification' },
  statuses: { running: 'running', waiting: 'waiting for you', interrupted: 'interrupted, resumable', completed: 'flow finished', rejected: 'rejected', failed: 'failed' },
  taskCreated: id => `Task ${id}`,
  working: (role, model) => `${role} is working (${model})`,
  retry: (role, attempt, reason) => `${role} delivered an invalid document, retry ${attempt}: ${reason}`,
  saved: (doc, path) => `${doc} saved: ${path}`,
  tokens: n => `${n} tokens used`,
  noTasks: 'No tasks yet.',
  goal: 'Goal',
  scope: 'Scope',
  outOfScope: 'Out of scope',
  criteria: 'Acceptance criteria',
  approach: 'Approach',
  files: 'Files',
  tasks: 'Tasks',
  risks: 'Risks',
  questionsTitle: 'The product manager has questions',
  confirmRequirements: 'Checkpoint 1: are the requirements and acceptance criteria right?',
  confirmDesign: 'Checkpoint 2: do you agree with this design?',
  approve: 'Approve and continue',
  revise: 'Give feedback and redo',
  edit: 'Edit directly in an editor',
  reject: 'Abandon this task',
  feedback: 'Your feedback',
  required: 'Required',
  editorFailed: reason => `Edit not applied: ${reason}`,
  paused: id => `Progress saved. Continue with: ${name} resume ${id}`,
  needsTerminal: 'Your input is needed, but this is not an interactive terminal.',
  completed: 'The flow has finished.',
  nothingVerified: 'Every acceptance criterion is unverified: this version runs no commands and changes no code. Reports arrive in milestone 4.',
  rejected: 'Task abandoned.',
  failed: reason => `Task failed: ${reason}`,
  unexpected: 'Unexpected error',
  errors: {
    NOT_A_GIT_REPO: 'Not inside a Git repository',
    CONFIG_MISSING: `No configuration yet, run ${name} init first`,
    CONFIG_INVALID: 'The configuration file is invalid',
    CONFIG_EXISTS: 'The configuration already exists and was not overwritten',
    MODEL_UNSUPPORTED: 'This version supports only demo/scripted; real models arrive in milestone 3',
    EMPTY_REQUEST: 'The request must not be empty',
    TASK_NOT_FOUND: 'Task not found',
    TASK_LOCKED: 'Another terminal is working on this task',
    TASK_NOT_RESUMABLE: 'This task has already ended',
    STALE_PROMPT: 'This question has already been answered',
    INVALID_RESPONSE: 'Invalid response',
    ROLE_FAILED: 'A role did not deliver a valid document',
    STORE_CORRUPT: 'Task data is corrupt',
  },
};

export function messagesFor(language: 'zh' | 'en'): Messages {
  return language === 'en' ? en : zh;
}
