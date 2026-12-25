export type Language = 'zh' | 'en';

/** 选择界面语言对应的文字。只用于给用户看的内容；给模型的说明统一用中文。 */
export type Say = (zh: string, en: string) => string;

export function sayIn(language: Language): Say {
  return (zh, en) => (language === 'en' ? en : zh);
}
