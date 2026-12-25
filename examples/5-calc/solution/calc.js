export class CalcError extends Error {
  constructor(message, position) {
    super(message);
    this.name = 'CalcError';
    this.position = position;
  }
}

const FUNCTIONS = { __proto__: null, min: Math.min, max: Math.max };

/** 计算表达式，支持四则运算、乘方、一元负号、变量以及 min 和 max。 */
export function evaluate(source, variables = {}) {
  const tokens = [...source.matchAll(/\d+(?:\.\d+)?|[A-Za-z_]\w*|\S/g)].map(m => ({ text: m[0], at: m.index }));
  let index = 0;
  const peek = () => tokens[index]?.text;
  const fail = (message, token = tokens[index]) => {
    throw new CalcError(message, token ? token.at : source.length);
  };
  const expect = text => (peek() === text ? index++ : fail(`缺少 ${text}`));

  function call(name) {
    const fn = FUNCTIONS[name.text] ?? fail(`未知函数：${name.text}`, name);
    expect('(');
    const args = [sum()];
    while (peek() === ',') {
      index++;
      args.push(sum());
    }
    expect(')');
    return fn(...args);
  }

  function primary() {
    const token = tokens[index];
    if (!token) fail('表达式意外结束');
    if (token.text === '(') {
      index++;
      const value = sum();
      expect(')');
      return value;
    }
    if (/^\d/.test(token.text)) {
      index++;
      return Number(token.text);
    }
    if (/^[A-Za-z_]/.test(token.text)) {
      index++;
      if (peek() === '(') return call(token);
      return Object.hasOwn(variables, token.text) ? variables[token.text] : fail(`未知变量：${token.text}`, token);
    }
    return fail(`意外的内容：${token.text}`);
  }

  function power() {
    const base = primary();
    if (peek() !== '^') return base;
    index++;
    return base ** unary();
  }

  function unary() {
    if (peek() !== '-') return power();
    index++;
    return -unary();
  }

  function product() {
    let value = unary();
    while (peek() === '*' || peek() === '/') value = tokens[index++].text === '*' ? value * unary() : value / unary();
    return value;
  }

  function sum() {
    let value = product();
    while (peek() === '+' || peek() === '-') value = tokens[index++].text === '+' ? value + product() : value - product();
    return value;
  }

  const result = sum();
  if (index < tokens.length) fail(`意外的内容：${peek()}`);
  return result;
}
