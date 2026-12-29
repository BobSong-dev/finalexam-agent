// Explicit delimiters take precedence. Restrict bare TeX to recognizable
// commands and short mathematical runs so prose and answer blanks stay text.
const start =
  /\$\$[^$]{1,1000}\$\$|\$[^$\n]{1,500}\$|\\\([^\n]{1,500}?\\\)|\\\[[\s\S]{1,1000}?\\\]|(?<![\w/\\])(?:[A-Za-z][′']?(?:\([a-zA-Z0-9]\))?\s*=\s*)?\\(?:lim|d?frac|tfrac|sqrt|i{1,3}nt|sum|prod|sin|cos|tan|log|ln|infty|pi|alpha|beta|theta|left|times|partial|vec|binom)(?![A-Za-z])|(?<![\w/])(?:[A-Za-z][′']?(?:\([a-zA-Z0-9]\))?)\s*=\s*[+\-−]?[a-zA-Z0-9]+(?:[+\-−*/^×÷][a-zA-Z0-9]+)+/g;

function bareFormula(text: string) {
  const run =
    /^(?:\\(?:[A-Za-z]+|[,;!: ])|[a-zA-Z0-9{}()[\]^+\-−*/=<>|′' \t]|_(?!_)|\.(?=\d))+/u.exec(
      text,
    )?.[0] ?? "";
  return run.replace(/\s+[a-zA-Z]{4,}\b[^]*$/u, "").trimEnd();
}

export function mathParts(text: string) {
  const parts: string[] = [];
  const pattern = new RegExp(start);
  let offset = 0;
  for (let i = 0; i < 50; i++) {
    const match = pattern.exec(text);
    if (!match) break;
    let formula = match[0];
    if (/\\[a-zA-Z]/.test(formula) && !/^(?:\$|\\[([])/.test(formula)) {
      const run = bareFormula(text.slice(match.index, match.index + 501));
      if (!run || run.length > 500) continue;
      formula = run;
      pattern.lastIndex = match.index + run.length;
    }
    parts.push(text.slice(offset, match.index), formula);
    offset = pattern.lastIndex;
  }
  parts.push(text.slice(offset));
  return parts;
}
