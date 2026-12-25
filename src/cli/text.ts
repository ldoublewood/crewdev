import { stripVTControlCharacters } from 'node:util';

/** 去掉终端控制字符。模型输出不可信，不能让它改写屏幕内容。 */
export function stripControls(text: string): string {
  return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}
