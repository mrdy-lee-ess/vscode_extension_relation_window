import type { CToken } from './c-tokens';

// Keep only bounded call sites, flat layouts and simple declarations. The
// normal automatic header walk can stop before the selected table is visible.
export interface CompilerTables {
  signatures: [line: number, declaration: string][];
  calls: [line: number, object: string, field: string][];
  layouts: [line: number, object: string, tag: string, fields: string[], slots: string[][]][];
}
export interface TableEvidence { tables?: CompilerTables }

// Accept only an unambiguous direct member call. A macro can remove or
// introduce other calls on the same line, or return a nested subobject.
export function singleTableCall(row: string) {
  if (row.length > 2048 || !row.includes('.') || /["']/.test(row)) return;
  const sites = row.matchAll(/\b([a-z_]\w*)\s*\.\s*([a-z_]\w*)\s*\(/gi);
  const site = sites.next().value;
  if (!site || sites.next().value || site[0].length > 256 || /(?:\.|->)\s*$/.test(row.slice(0, site.index))) return;
  return { name: site[1], field: site[2] };
}

function fieldsOf(output: string, tag: string) {
  // Require a single flat definition. Unions, bitfields, multiple declarators
  // and nested aggregates need a full layout and must not shift later slots.
  const pattern = new RegExp('\\bstruct\\s+' + tag + '\\s*\\{', 'g');
  const start = pattern.exec(output);
  if (!start || pattern.test(output)) return;
  const end = output.indexOf('}', start.index);
  if (end < 0 || end - start.index > 32768) return;
  const body = output.slice(start.index + start[0].length, end).replace(/^# [^\n]*/gm, '').trim();
  if (!body.endsWith(';') || /[{}"'#]/.test(body)) return;
  const names: string[] = [];
  for (const decl of body.slice(0,-1).split(';')) {
    if (decl.length > 1024) return;
    const text = decl.trim();
    const field = /^[\w\s*]+\(\s*\*\s*([a-z_]\w*)\s*\)\s*\([^();]*\)$/i.exec(text)
      ?? /^[\w\s*]+[\s*]([a-z_]\w*)$/i.exec(text);
    if (!field || names.length >= 128 || field[1].length > 128 || names.includes(field[1])) return;
    names.push(field[1]);
  }
  return names;
}

// A macro in the source can expand into several positions. Only use a
// positional name if the preprocessor places that name in the same slot.
function initializerSlots(output: string, at: number, array: boolean) {
  const block = output.slice(at, at + 8192);
  const end = /}\s*;/.exec(block);
  if (!end) return;
  const text = block.slice(0, end.index).replace(/"[^"\\\n]*"/g, '0').trim().replace(/,$/, '').trim();
  if (array && !(text.startsWith('{') && text.endsWith('}'))) return;
  const rows = array ? text.slice(1, -1).split(/}\s*,\s*\{/) : [text];
  if (rows.length > 32) return;
  const slots: string[][] = [];
  for (const row of rows) {
    if (!/^[\w\s(),&]*$/.test(row) || /\([^()]*,/.test(row.replace(/\(\s*\w+\s*\)/g, '0'))) return;
    const parts = row.trim().replace(/,$/, '').split(',');
    if (parts.length > 128) return;
    slots.push(parts.map(p => /^\s*&?\s*([a-z_]\w*)\s*$/i.exec(p)?.[1] ?? ''));
  }
  return slots;
}

// GCC emits line markers for many different files. Retain only compact,
// one-based inclusive ranges for this invocation's primary input.
export function emittedSourceLines(output: string, source: string, evidence?: TableEvidence) {
  const calls: CompilerTables['calls'] = [], layouts: CompilerTables['layouts'] = [];
  const signatures: CompilerTables['signatures'] = [];
  let header: [number, string] | undefined;
  let layoutChecks = 0;
  if (evidence) delete evidence.tables;
  if (!output.endsWith('\n') || !/^# [01] "/.test(output)) return;
  const ranges: number[] = [];
  let pending = '', offset = 0;
  function flush() {
    const row = pending, line = ranges.at(-1);
    if (!line || row.length > 2048) return;
    if (row.length <= 384 && /^[\w \t*]+[ \t*]\w+\([\w \t,*]*\)\s*$/.test(row))
      header = [line, row.trimEnd()];
    if (calls.length < 256 && row.includes('.')) {
      const site = singleTableCall(row);
      if (site) calls.push([line, site.name, site.field]);
      if (site && header && signatures.length < 16) {
        signatures.push(header);
        header = undefined;
      }
    }
    if (offset >= 0 && layoutChecks < 16 && row.includes('struct') && row.includes('=')) {
      const table = /^(?:static\s+)?const\s+struct\s+(\w+)\s+(\w+)\s*(?:\[\s*\d*\s*\]\s*)?=\s*\{/.exec(row);
      if (table && table[0].length <= 256) {
        layoutChecks++;
        const fields = fieldsOf(output, table[1]);
        const slots = fields && initializerSlots(output, offset + table[0].length, table[0].includes('['));
        if (fields && slots) layouts.push([line, table[2], table[1], fields, slots]);
      }
    }
  }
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
      if (evidence) {
        if (line !== end) {
          flush();
          pending = row;
          offset = endOfLine - row.length;
        } else if (pending.length <= 2048) {
          // GCC may split a macro expansion around system header tokens.
          pending += ' ' + row;
          offset = -1;
        }
      }
      if (line === end) { line++; continue; }
      if (end && line === end + 1) ranges[ranges.length-1] = line;
      else ranges.push(line,line);
      if (ranges.length > 32768) return;
    }
    line++;
  }
  if (evidence) flush();
  if (evidence && (calls.length || layouts.length)) evidence.tables = { calls, layouts, signatures };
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
