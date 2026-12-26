/** 常见格式的密钥。用户的仓库或命令输出里可能带有它们。 */
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bxox[abpr]-[0-9A-Za-z-]{10,}/g,
  /\be2b_[0-9a-f]{30,}/g,
];

/** 去掉文本中的已知密钥和看起来像密钥的内容。内容写进数据库、日志或发给模型之前都要经过它。 */
export function createSecretFilter(secrets: string[] = []): (text: string) => string {
  const known = secrets.filter(s => s.length >= 8).sort((a, b) => b.length - a.length);
  return text => PATTERNS.reduce((result, pattern) => result.replace(pattern, '[已隐藏]'), known.reduce((result, secret) => result.replaceAll(secret, '[已隐藏]'), text));
}
