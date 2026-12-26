import type { TaskMode } from '../engine/index.js';

export interface RunArguments {
  request: string;
  mode: TaskMode;
  cloud: boolean;
  model?: string;
  /** 所有者/仓库名。 */
  repository?: string;
}

/**
 * 解析 run 的参数。选项可以写在需求的前面或后面；写错的选项返回 undefined，不能当成需求发给模型。
 */
export function parseRun(args: string[]): RunArguments | undefined {
  const words = [...args];
  // 默认就是精简模式，--lite 仍然可用。
  const result: Omit<RunArguments, 'request'> = { mode: 'lite', cloud: false };
  const flag = (name: string | undefined) => {
    if (name === '--full') result.mode = 'full';
    else if (name === '--lite') result.mode = 'lite';
    else if (name === '--cloud') result.cloud = true;
    else return false;
    return true;
  };
  const option = (name: string | undefined, value: string | undefined) => {
    if (!value || value.startsWith('--')) return false;
    if (name === '--model') result.model = value;
    else if (name === '--repo') result.repository = value;
    else return false;
    return true;
  };
  for (;;) {
    if (flag(words[0])) words.shift();
    else if (option(words[0], words[1])) words.splice(0, 2);
    else if (words.length > 1 && flag(words.at(-1))) words.pop();
    else if (words.length > 2 && option(words.at(-2), words.at(-1))) words.splice(-2);
    else break;
  }
  if (words.length === 0 || words[0]!.startsWith('--') || words.at(-1)!.startsWith('--')) return undefined;
  return { ...result, request: words.join(' ') };
}
