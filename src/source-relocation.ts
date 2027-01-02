import { identifier, locationIn, tokenizeC } from './c-tokens';
import { FileAnalysis, Location, fileKey, locationKey } from './model';

// Align the spelling, not just the file size. Token boundaries must agree
// in order; the caller separately verifies binding, flow and all changed calls.
function align(before: string, after: string, uri: string) {
  const locate = locationIn(after, uri);
  const left = tokenizeC(before, locationIn(before, uri), true), right = tokenizeC(after, locate, true);
  if (left.length !== right.length) return;
  const lines = new Map<number, number>();
  const splitEnds = new Map<number, number>();
  const shifts: { at: number; delta: number }[] = [];
  const mark = (from: number, to: number) => {
    if (to - from !== (shifts.at(-1)?.delta ?? 0)) shifts.push({ at: from, delta: to - from });
  };
  let renamed = false, newLines = false;
  for (const [i, a] of left.entries()) {
    const b = right[i];
    if (a.directive !== b.directive) return;
    if (a.text === b.text && a.location.end - a.location.start !== b.location.end - b.location.start) return;
    if (a.text !== b.text) {
      const numericOption = a.directive && /^\d+[uUlL]*$/.test(a.text) && /^\d+[uUlL]*$/.test(b.text);
      if (!numericOption && (!identifier.test(a.text) || !identifier.test(b.text))) return;
      renamed = true;
    }
    if (i) {
      const prev = left[i - 1], oldEnd = prev.location.end, newEnd = right[i - 1].location.end;
      // Registrations retain expression spelling. Only accept changes in
      // spacing between statements, definitions and directive lines.
      const boundary = prev.directive ? !a.directive || a.text === '#' : prev.text === '}' || prev.text === ';';
      if (!boundary && before.slice(oldEnd, a.location.start) !== after.slice(newEnd, b.location.start)) return;
      // Splitting "}void" gives the same old offset two different destinations.
      if (oldEnd === a.location.start && newEnd !== b.location.start) splitEnds.set(oldEnd, newEnd);
    }
    if (a.location.line !== b.location.line)
      lines.set(a.location.line + 1, b.location.line + 1);
    newLines ||= a.location.line !== b.location.line || a.location.column !== b.location.column;
    mark(a.location.start, b.location.start);
    mark(a.location.end, b.location.end);
  }
  function offset(pos: number) {
    let lo = 0, hi = shifts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (shifts[mid].at <= pos) lo = mid + 1; else hi = mid;
    }
    return pos + (lo ? shifts[lo - 1].delta : 0);
  }
  const end = (pos: number) => splitEnds.get(pos) ?? offset(pos);
  return { offset, end, locate, lines, renamed, moved: shifts.length > 0 || newLines };
}

type Alignment = NonNullable<ReturnType<typeof align>>;
const identityFields = new Set(['id','ownerId','targetId','functionId','localId','memberOf','anonymousMemberOf',
  'key','flowKey','macroIds','alternatives','params','local']);

// Only project-derived facts have to move. New parsing provides the actual
// source, declarations and macro timelines. Never edit a shared worker page.
export function sourceRelocation(previous: FileAnalysis[], current: FileAnalysis[]) {
  const maps = new Map<string, Alignment>(), expandedCalls = new Set<string>();
  let renamed = false;
  for (const [i, file] of current.entries()) {
    const old = previous[i];
    if (old === file || old.text === file.text) continue;
    const map = maps.get(file.uri) ?? align(old.text, file.text, file.uri);
    if (!map) return;
    renamed ||= map.renamed;
    if (!map.moved) continue;
    maps.set(file.uri, map);
    maps.set(fileKey(file), map);
    // FunctionArguments collapses variant numbers in its site IDs.
    for (const ref of old.references) if (ref.flowKey?.includes(':variant:'))
      expandedCalls.add(ref.flowKey.replace(/:variant:\d+:/, ':'));
  }
  // Collect the same keys used for relocation, including nested evidence and diagnostic paths.
  function lookup(key: string, keys?: Set<string>) {
    keys?.add(key);
    return maps.get(key);
  }
  // Expanded flow uses parser-relative offsets under :variant:. Persistent
  // locals, source references and the owning function still use source offsets.
  function identity(id: string, local?: Alignment, keys?: Set<string>) {
    const argument = id.indexOf(':argument:');
    if (local && !id.includes(':variant:') && !(argument >= 0 && expandedCalls.has(id.slice(0, argument)))) {
      id = id.replace(/:call:(\d+):(\d+)/, (_, a, b) => ':call:' + local.offset(+a) + ':' + local.end(+b))
        .replace(/:local:(\d+):/, (_, a) => ':local:' + local.offset(+a) + ':');
    }
    if (local) id = id.replace(/:static:(\d+):/, (_, a) => ':static:' + local.offset(+a) + ':');
    return id.replace(/([a-f0-9]{64}|[a-z][a-z0-9+-]*:\/\/.*?)([#@])(\d+)/g, (all, key, marker, n) => {
      const map = lookup(key, keys);
      return map ? key + marker + map.offset(+n) : all;
    });
  }
  function move<T>(value: T, local?: Alignment, field = '', keys?: Set<string>): T {
    if (typeof value === 'string') {
      if (identityFields.has(field)) return identity(value, local, keys) as T;
      if (local && value.startsWith('Line '))
        return value.replace(/^Line (\d+): /, (_, line) => 'Line ' + (local.lines.get(+line) ?? line) + ': ') as T;
      // The preprocessor copies include notices into the whole translation
      // unit and, for a single notice, into individual call reasons.
      if (value.startsWith('Build preprocessing: Header not resolved at '))
        return value.replace(/^(Build preprocessing: Header not resolved at )(.+?):(\d+): /,
          (_, prefix, uri, line) => prefix + uri + ':' + (lookup(uri, keys)?.lines.get(+line) ?? line) + ': ') as T;
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      let copy;
      for (let i = 0; i < value.length; i++) {
        const moved = move(value[i], local, field, keys);
        if (moved !== value[i]) (copy ??= value.slice())[i] = moved;
      }
      return (copy ?? value) as T;
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.start === 'number' && typeof entry.uri === 'string' && typeof entry.end === 'number') {
      const loc = value as unknown as Location, map = lookup(locationKey(loc), keys);
      if (!map) return value;
      const start = map.offset(loc.start), end = loc.end === loc.start ? start : map.end(loc.end);
      return { ...value, ...map.locate(start, end) };
    }
    let copy: Record<string, unknown> | undefined;
    for (const [name, child] of Object.entries(entry)) {
      const moved = local && (name === 'start' || name === 'end') && typeof child === 'number'
        ? (name === 'end' ? local.end(child) : local.offset(child)) : move(child, local, name, keys);
      if (moved !== child) (copy ??= { ...entry })[name] = moved;
    }
    return (copy ?? value) as T;
  }
  return { moved: !!maps.size, onlyPositions: maps.size > 0 && !renamed,
    touches: (keys: ReadonlySet<string>) => {
      for (const key of keys) if (maps.has(key)) return true;
      return false;
    },
    forFile: (file: FileAnalysis, keys?: Set<string>) => {
      const local = lookup(fileKey(file), keys);
      return <T>(value: T) => maps.size ? move(value, local, '', keys) : value;
    } };
}
