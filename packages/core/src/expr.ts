/** Calculated-field arithmetic: + - * / parens, measure names, numbers. */
export function evalExpression(
  expression: string,
  values: Map<string, number>,
): number {
  const names = [...values.keys()].sort((a, b) => b.length - a.length);
  let pos = 0;
  const skip = () => { while (expression[pos] === " ") pos++; };
  const parseExpr = (): number => {
    let left = parseTerm();
    for (;;) {
      skip();
      if (expression[pos] === "+") { pos++; left += parseTerm(); }
      else if (expression[pos] === "-") { pos++; left -= parseTerm(); }
      else return left;
    }
  };
  const parseTerm = (): number => {
    let left = parseFactor();
    for (;;) {
      skip();
      if (expression[pos] === "*") { pos++; left *= parseFactor(); }
      else if (expression[pos] === "/") {
        pos++;
        const divisor = parseFactor();
        left = divisor === 0 ? Number.NaN : left / divisor;
      } else return left;
    }
  };
  const parseFactor = (): number => {
    skip();
    if (expression[pos] === "-") { pos++; return -parseFactor(); }
    if (expression[pos] === "(") {
      pos++;
      const value = parseExpr();
      skip();
      if (expression[pos] === ")") pos++;
      return value;
    }
    for (const name of names) {
      if (expression.startsWith(name, pos)) {
        pos += name.length;
        return values.get(name)!;
      }
    }
    const num = expression.slice(pos).match(/^\d+\.?\d*/);
    if (num) {
      pos += num[0].length;
      return Number(num[0]);
    }
    throw new Error(
      `Unknown name in calculated field expression "${expression}" at ${pos}. ` +
        `Available measures: ${names.join(", ")}`,
    );
  };
  return parseExpr();
}

