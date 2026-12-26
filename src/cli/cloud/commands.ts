import * as p from '@clack/prompts';
import { Engine } from '../../engine/index.js';
import { askApproval, askBudget, askUser } from '../ask-user.js';
import type { Messages } from '../messages.js';
import type { RunArguments } from '../parse-run.js';
import { showEvent } from '../show-event.js';
import { stripControls } from '../text.js';
import { CloudClient, CloudError, forgetLogin, readLogin, saveLogin, type CloudPrompt, type CloudTask } from './client.js';
import { inspectLocalRepository } from './local-repository.js';

const LOGIN_POLL_MS = 2000;
const PRICING = { pricing: { currency: 'USD' } };

export async function logIn(address: string | undefined, m: Messages): Promise<number> {
  const server = checkServer(address ?? readLogin()?.server, m);
  const anonymous = new CloudClient(server, m);
  const { deviceCode, userCode, url } = await anonymous.request<{ deviceCode: string; userCode: string; url: string }>('POST', '/auth/device');
  p.note(stripControls(m.cloud.openPage(url, userCode)));
  p.log.step(m.cloud.waitingLogin);
  for (;;) {
    await new Promise(done => setTimeout(done, LOGIN_POLL_MS));
    const result = await anonymous.request<{ status: 'pending' | 'expired' | 'approved'; token?: string }>('POST', '/auth/device/token', { deviceCode });
    if (result.status === 'expired') throw new CloudError(m.cloud.loginExpired);
    if (result.status !== 'approved') continue;
    saveLogin({ server, token: result.token! });
    const me = await CloudClient.fromLogin(m).request<{ login: string }>('GET', '/api/me');
    p.log.success(stripControls(m.cloud.loggedIn(me.login, server)));
    return 0;
  }
}

export async function logOut(m: Messages): Promise<number> {
  // 服务器连不上时，也要删除本机保存的令牌。
  if (readLogin()) await CloudClient.fromLogin(m).request('POST', '/auth/logout').catch(() => undefined);
  forgetLogin();
  p.log.success(m.cloud.loggedOut);
  return 0;
}

function checkServer(address: string | undefined, m: Messages): string {
  if (!address) throw new CloudError(m.cloud.serverNeeded);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new CloudError(m.cloud.serverNeeded);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new CloudError(m.cloud.serverUnsafe);
  return url.origin;
}

export async function runInCloud(args: RunArguments, m: Messages): Promise<number> {
  const client = CloudClient.fromLogin(m);
  const local = inspectLocalRepository();
  const fullName = args.repository ?? local.fullName;
  if (!fullName) throw new CloudError(m.cloud.noRepository);
  const model = args.model ?? (await localModel());
  if (!model) throw new CloudError(m.cloud.noModel);
  const repositories = await client.request<{ id: string; fullName: string }[]>('GET', '/api/repositories');
  const repository = repositories.find(r => r.fullName.toLowerCase() === fullName.toLowerCase());
  if (!repository) throw new CloudError(m.cloud.notAuthorized(fullName, client.server));

  // 明确指定了别的仓库时，当前目录的改动与它无关。
  const notices = fullName.toLowerCase() !== local.fullName?.toLowerCase() ? [] : [
    local.uncommitted > 0 && m.cloud.uncommitted(local.uncommitted),
    local.unpushed > 0 && m.cloud.unpushed(local.unpushed),
    local.branch && local.defaultBranch && local.branch !== local.defaultBranch && m.cloud.otherBranch(local.branch, local.defaultBranch),
  ].filter(text => typeof text === 'string');
  for (const text of notices) p.log.warn(stripControls(text));
  if (notices.length > 0 && process.stdin.isTTY) {
    if ((await p.confirm({ message: m.cloud.continueAnyway, active: m.cloud.yes, inactive: m.cloud.no })) !== true) return 0;
  }

  const { id } = await client.request<{ id: string }>('POST', '/api/tasks', { repositoryId: repository.id, request: args.request, mode: args.mode, model });
  p.log.success(m.cloud.started(id, client.taskUrl(id)));
  return follow(client, id, m);
}

/** 本机配置里工程师使用的模型。没有配置或使用模拟模型时返回 undefined。 */
async function localModel(): Promise<string | undefined> {
  try {
    const { model } = (await Engine.open({ cwd: process.cwd() })).config().roles.engineer;
    return model.startsWith('demo/') ? undefined : model;
  } catch {
    return undefined;
  }
}

export async function watchTask(id: string, m: Messages): Promise<number> {
  return follow(CloudClient.fromLogin(m), id, m);
}

export async function cancelTask(id: string, m: Messages): Promise<number> {
  await CloudClient.fromLogin(m).request('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`);
  p.log.success(m.cloud.cancelRequested);
  return 0;
}

/** 只处理当前的待确认事项，不继续跟踪进度。 */
export async function approveTask(id: string, m: Messages): Promise<number> {
  const client = CloudClient.fromLogin(m);
  const task = await client.request<CloudTask>('GET', `/api/tasks/${encodeURIComponent(id)}`);
  const [prompt] = task.prompts;
  if (!prompt) {
    p.log.info(m.cloud.nothingPending);
    return 0;
  }
  if (!process.stdin.isTTY) {
    p.log.warn(m.needsTerminal);
    return 3;
  }
  return (await handle(client, id, prompt, m)) ? 0 : 130;
}

/** 显示进度，直到任务结束。需要用户处理时直接在这里询问。离开不影响任务。 */
async function follow(client: CloudClient, id: string, m: Messages): Promise<number> {
  const onInterrupt = () => {
    p.log.warn(m.cloud.leaving(id));
    process.exit(130);
  };
  process.on('SIGINT', onInterrupt);
  /** 已经问过的事项，不重复询问。 */
  const asked = new Set<string>();
  let status = '';
  try {
    for await (const update of client.follow(id)) {
      if (update.type === 'log') {
        // 新建任务时已经显示过编号；需要处理的事项由下面统一询问。
        if (update.event.type !== 'task_created') showEvent(update.event, PRICING, m);
        continue;
      }
      const { task } = update;
      if (task.status !== status) p.log.info(m.cloud.statuses[(status = task.status)] ?? status);
      if (task.status === 'completed') {
        p.log.success(m.cloud.completed(client.taskUrl(id)));
        return 0;
      }
      if (task.status === 'cancelled') return 0;
      if (task.status === 'failed') {
        p.log.error(stripControls(m.failed(task.error ?? '')));
        return 1;
      }
      const prompt = task.prompts.find(item => !asked.has(item.id));
      if (task.status !== 'waiting' || !prompt) continue;
      asked.add(prompt.id);
      if (!process.stdin.isTTY) {
        p.log.warn(m.cloud.needsYou(id));
        return 3;
      }
      if (!(await handle(client, id, prompt, m))) {
        p.log.warn(m.cloud.leaving(id));
        return 130;
      }
    }
    return 0;
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}

/** 询问用户并提交答复。用户放弃回答时返回 false。 */
async function handle(client: CloudClient, taskId: string, prompt: CloudPrompt, m: Messages): Promise<boolean> {
  const answer = await ask(prompt, m);
  if (!answer) return false;
  try {
    await client.request('POST', `/api/tasks/${encodeURIComponent(taskId)}/prompts/${encodeURIComponent(prompt.id)}/answer`, answer);
    p.log.success(m.cloud.handled);
  } catch (error) {
    if (!(error instanceof CloudError) || error.status !== 409) throw error;
    p.log.info(m.cloud.handledElsewhere);
  }
  return true;
}

async function ask(prompt: CloudPrompt, m: Messages): Promise<object | undefined> {
  switch (prompt.kind) {
    case 'gate':
      return askUser(prompt.payload, m);
    case 'approval':
      return askApproval(prompt.payload, m);
    case 'budget':
      return askBudget(prompt.payload, m);
    case 'retry': {
      p.log.warn(stripControls(m.cloud.retry(prompt.payload.error)));
      const again = await p.confirm({ message: m.cloud.retryQuestion, active: m.cloud.retryYes, inactive: m.cloud.retryNo });
      return again === true ? { action: 'continue' } : undefined;
    }
  }
}
