import type { CToken } from './c-tokens';

// GCC emits line markers for many different files. Retain only compact,
// one-based inclusive ranges for this invocation's primary input.
export function emittedSourceLines(output: string, source: string) {
  if (!output.endsWith('\n') || !/^# [01] "/.test(output)) return;
  const ranges: number[] = [];
  let main = false, line = 0, first = true, returned = false;
  for (let start=0; start<output.length;) {
    const endOfLine=output.indexOf('\n',start);
    const row=output.slice(start,endOfLine).trimStart();
    start=endOfLine+1;
    if (row.startsWith('# ')) {
      const marker = /^# (\d+) "([^"\\]*)"(?: [1-4])*\r?$/.exec(row);
      if (!marker) return;
      main = marker[2] === source;
      if (first && !main) return;
      // A unit with no active declarations can still return from a header.
      if (main && /" 2(?: |$)/.test(row.trimEnd())) returned = true;
      first = false;
      line = Number(marker[1]);
      continue;
    }
    if (main && row.trim() && !row.startsWith('#')) {
      const end = ranges.at(-1) ?? 0;
      if (!line || line < end || line > 8_000_000) return;
      if (line === end) { line++; continue; }
      if (end && line === end + 1) ranges[ranges.length-1] = line;
      else ranges.push(line,line);
      if (ranges.length > 32768) return;
    }
    line++;
  }
  return ranges.length || returned ? ranges : undefined;
}

// Resolve arms, not arbitrary blank lines: a macro call may expand to nothing.
// Only punctuation outside macro arguments can prove
// absence without positive evidence from an alternate arm.
export function compilerChoices(source: string, tokens: CToken[], emitted: number[]) {
  const last = emitted.at(-1);
  if (last && last > source.split('\n').length) return;
  type Arm = { offset: number; hit: boolean; statement: boolean; otherwise: boolean };
  const stack: Arm[][] = [], result = new Map<number,boolean>();
  let cursor = 0, parens = 0;
  for (let i = 0; i < tokens.length; i++) {
    const {text,location} = tokens[i], line = location.line + 1;
    if (text === '#' && (!i || tokens[i-1].location.line !== location.line)) {
      const name = tokens[i+1]?.text ?? '';
      if (name === 'line' || /^\d/.test(name)) return;
      if (name === 'if' || name === 'ifdef' || name === 'ifndef') stack.push([]);
      if (['if','ifdef','ifndef','elif','elifdef','elifndef','else'].includes(name)) {
        stack.at(-1)?.push({offset:location.start,hit:false,statement:false,otherwise:name==='else'});
      } else if (name === 'endif') {
        const arms = stack.pop();
        if (!arms?.length) return;
        let selected = arms.findIndex(a=>a.hit);
        const parent = stack.at(-1)?.at(-1);
        if (selected >= 0) {
          if (arms.some((arm,n)=>arm.hit && n!==selected)) return;
          if (parent) parent.hit = true;
        } else if (arms.at(-1)!.otherwise) {
          // A directive-only alternate may emit no C tokens. Select it
          // only when all other arms necessarily emit a statement.
          const empty = arms.filter(a=>!a.statement);
          if (!empty.length && parent) parent.statement = true;
          if (empty.length !== 1) continue;
          selected = arms.indexOf(empty[0]);
        } else {
          for (const arm of arms) if (arm.statement) result.set(arm.offset,false);
          continue;
        }
        for (let n=0;n<=selected;n++) if (!arms[n].otherwise) result.set(arms[n].offset,n===selected);
      }
      let end = source.indexOf('\n', location.start);
      while (end>=0 && source[end-(source[end-1]==='\r'?2:1)]==='\\') end=source.indexOf('\n',end+1);
      while (i+1<tokens.length && tokens[i+1].location.start<(end<0?source.length:end)) i++;
      continue;
    }
    if (text === '(') parens++;
    if (text === ')') parens--;
    const arm = stack.at(-1)?.at(-1);
    if (!arm) continue;
    while (cursor<emitted.length && line>emitted[cursor+1]) cursor+=2;
    if (line>=emitted[cursor]) arm.hit=true;
    if (parens===0 && (text===';' || text===',' || text===':' || text==='{' || text==='}')) arm.statement=true;
  }
  return stack.length ? undefined : result;
}
