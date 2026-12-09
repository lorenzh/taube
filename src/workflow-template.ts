const open = "$" + "{";
function quoteEnd(s: string, i: number, quote: string) {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === quote) return j;
    if (s[j] === "\\" && quote !== "`") j++;
  }
  throw Error("Close the quoted string in the placeholder.");
}
function regexEnd(s: string, i: number) {
  let bracket = false;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (/['"`{}]/.test(c)) break;
    if (c === "/" && !bracket) return j;
    if (c === "[") bracket = true;
    if (c === "]") bracket = false;
    if (c === "\\") {
      if (/['"`{}]/.test(s.charAt(j + 1))) break;
      j++;
    }
  }
  throw Error("Move this regular expression to a transform.");
}
function templateEnd(s: string, i: number, close: string) {
  for (let j = i; j < s.length; j++) {
    if (s.startsWith(close, j)) return j + close.length;
    if (s[j] === "\\") j++;
    else if (s[j] === "{") j = placeholderEnd(s, j + 1);
  }
  throw Error("Close the JSONata template string.");
}
// Consume complete tokens so a division sign after an operand stays division,
// and a slash after an operator begins a regular expression.
function token(
  s: string,
  i: number,
  operand: boolean,
  word: RegExp,
): [number, boolean] {
  const c = s[i];
  if (s.startsWith("/*", i))
    throw Error("Move the commented expression to a transform.");
  if (/['"`]/.test(c)) return [quoteEnd(s, i, c) + 1, false];
  if (c === "/" && operand) return [regexEnd(s, i) + 1, false];
  if (c === "«") return [templateEnd(s, i + 1, "»"), false];
  if (operand && s.startsWith("<<", i))
    return [templateEnd(s, i + 2, ">>"), false];
  word.lastIndex = i;
  const name = word.exec(s);
  if (name) return [word.lastIndex, ["and", "or", "in"].includes(name[0])];
  if (/\s/.test(c)) return [i + 1, operand];
  return [i + 1, !")]}".includes(c)];
}
function placeholderEnd(s: string, start: number) {
  let depth = 1;
  let operand = true;
  const word = /[\p{L}\p{N}_$]+/uy;
  for (let i = start; i < s.length; ) {
    if (s[i] === "{") depth++;
    if (s[i] === "}" && --depth === 0) return i;
    [i, operand] = token(s, i, operand, word);
  }
  throw Error(
    "Close the placeholder or escape its opening dollar with a second dollar.",
  );
}
export function templateParts(s: string) {
  const parts: (string | { source: string })[] = [];
  let text = "";
  for (let i = 0; i < s.length; ) {
    if (s.startsWith(`$${open}`, i)) {
      text += open;
      i += 3;
    } else if (s.startsWith(open, i)) {
      const end = placeholderEnd(s, i + 2);
      parts.push(text, { source: s.slice(i + 2, end) });
      text = "";
      i = end + 1;
    } else text += s[i++];
  }
  parts.push(text);
  return parts;
}
