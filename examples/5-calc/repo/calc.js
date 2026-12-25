/** 计算四则运算表达式，支持小数和括号。 */
export function evaluate(source) {
  const tokens = source.match(/\d+(?:\.\d+)?|[-+*/()]|\S/g) ?? [];
  let index = 0;

  function primary() {
    const token = tokens[index++];
    if (token === '(') {
      const value = sum();
      if (tokens[index++] !== ')') throw new Error('缺少右括号');
      return value;
    }
    if (token === undefined || !/^\d/.test(token)) throw new Error(`意外的内容：${token}`);
    return Number(token);
  }

  function product() {
    let value = primary();
    while (tokens[index] === '*' || tokens[index] === '/') {
      value = tokens[index++] === '*' ? value * primary() : value / primary();
    }
    return value;
  }

  function sum() {
    let value = product();
    while (tokens[index] === '+' || tokens[index] === '-') {
      value = tokens[index++] === '+' ? value + product() : value - product();
    }
    return value;
  }

  const result = sum();
  if (index < tokens.length) throw new Error(`意外的内容：${tokens[index]}`);
  return result;
}
