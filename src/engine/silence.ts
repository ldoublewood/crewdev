/** 在 @ 和 # 后面插入看不见的字符：GitHub 不会再通知别人，也不会关联或关闭其他问题。 */
export function silence(text: string): string {
  return text.replace(/@(?=[\w-])/g, '@\u200b').replace(/#(?=\d)/g, '#\u200b').replace(/\b(GH-)(?=\d)/gi, '$1\u200b');
}
