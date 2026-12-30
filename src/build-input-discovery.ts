import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { analysisScope } from './analysis-policy';

export type InputWindow = {
  root: string; since: number; until: number; include?: string[]; exclude?: string[];
};
type Rule = { target: string; inputs: string[]; cwd?: string; mtime?: bigint };
export type ObservedInputs = ReturnType<typeof scanBuildInputs>;

function words(line: string) {
  return (line.match(/(?:\\[ \t#:\\]|[^ \t])+/g) ?? [])
    .map(s => s.replace(/\\([ \t#:\\])/g, '$1').replace(/\$\$/g, '$'));
}

function makeRule(data: Buffer): Rule | undefined {
  // The remaining rules from -MP are phony header targets.
  const line = data.toString().replace(/\\\r?\n/g, ' ').split(/\r?\n/, 1)[0];
  const i = line.search(/:\s/);
  if (i < 0) throw Error('Invalid dependency rule');
  const target = words(line.slice(0,i)).find(s => /\.(?:o|obj)$/i.test(s));
  const inputs = words(line.slice(i+1));
  if (target && inputs[0]?.endsWith('.c')) return { target, inputs };
}

// Ninja consumes the depfile. Read only its v4 log, never execute a workspace build tool.
function ninjaRules(data: Buffer, cwd: string): Rule[] {
  const paths: string[] = [], latest = new Map<number, {deps:number[]; mtime:bigint}>();
  const invalid = () => { throw Error('Unsupported or incomplete Ninja dependency log'); };
  if (data.toString('ascii',0,12) !== '# ninjadeps\n' || data.readUInt32LE(12) !== 4) invalid();
  for (let offset = 16; offset < data.length;) {
    const tag = data.readUInt32LE(offset);
    offset += 4;
    const size = tag & 0x7fffffff, end = offset + size;
    if (size % 4 || size < 8 || end > data.length) invalid();
    if (tag >>> 31) {
      const output = data.readUInt32LE(offset);
      if (size < 12 || output >= paths.length) invalid();
      const deps: number[] = [];
      for (let i = offset+12; i < end; i+=4) {
        const id = data.readUInt32LE(i);
        if (id >= paths.length) invalid();
        deps.push(id);
      }
      latest.set(output, {deps, mtime:data.readBigUInt64LE(offset+4)});
    } else {
      if (~data.readInt32LE(end-4) !== paths.length) invalid();
      paths.push(data.toString('utf8',offset,end-4).replace(/\0+$/, ''));
    }
    offset = end;
  }
  const rules: Rule[] = [];
  for (const [id, {deps,mtime}] of latest) {
    if (paths[deps[0]]?.endsWith('.c') && /\.(?:o|obj)$/i.test(paths[id]))
      rules.push({ target: paths[id], inputs: deps.map(i => paths[i]), cwd, mtime });
  }
  return rules;
}

function add(map: Map<string,string[]>, key: string, file: string) {
  const list = map.get(key);
  if (list) list.push(file);
  else map.set(key,[file]);
}

// Relative targets often start with ../../ and the depfile need not be beside the source.
// Keep only interpretations supported by both the actual object and local prerequisites.
function splitRelative(file: string) {
  const parts = path.normalize(file).split(path.sep);
  let up = 0;
  while (parts[up] === '..') up++;
  return { up, tail: parts.slice(up).join(path.sep) };
}

function resolveRule(rule: Rule, output: string, local: Set<string>, byName: Map<string,string[]>) {
  const relative = rule.inputs.filter(s => !path.isAbsolute(s) && /\.[ch]$/.test(s));
  const absolute = path.isAbsolute(rule.target);
  const { up, tail } = splitRelative(rule.target);
  if (absolute ? output !== rule.target : !output.endsWith(path.sep + tail)) return;
  const prefix = output.slice(0,-tail.length);
  if (rule.cwd) return path.resolve(rule.cwd,rule.target) === output ? relative.map(s => path.resolve(rule.cwd!,s)) : undefined;
  if (!absolute && relative.every(item => splitRelative(item).up >= up))
    return relative.map(s => path.resolve(prefix, path.normalize(s).split(path.sep).slice(up).join(path.sep)));
  if (!relative.length) return [];
  const anchor = relative.find(s => !splitRelative(s).up);
  if (!anchor) return;
  const source = path.normalize(anchor);
  let best: string[] | undefined, score = 0, tie = false;
  for (const file of byName.get(path.basename(source)) ?? []) {
    if (!file.endsWith(path.sep + source)) continue;
    const cwd = file.slice(0,-source.length);
    if (path.resolve(cwd,rule.target) !== output) continue;
    const files = relative.map(s => path.resolve(cwd,s));
    if (!path.isAbsolute(rule.inputs[0]) && !local.has(files[0])) continue;
    const found = files.filter(f => local.has(f)).length;
    if (found > score) { best = files; score = found; tie = false; }
    else if (found === score) tie = true;
  }
  return tie ? undefined : best;
}

// Called in a short-lived analysis worker. Never open any path supplied by a dependency record.
export function scanBuildInputs(window: InputWindow) {
  const root = path.resolve(window.root), real = realpathSync(root);
  const local = new Set<string>(), byName = new Map<string,string[]>(), objects = new Map<string,string[]>();
  const files = new Set<string>(), external = new Set<string>(), blocked = new Set<string>();
  const settings: Record<string,unknown> = {include:window.include, exclude:window.exclude};
  const scope = analysisScope({get: (key, fallback) => (settings[key] ?? fallback) as typeof fallback});
  const metadata = analysisScope({get: (key, fallback) => (key === 'exclude' ? window.exclude ?? [] : fallback) as typeof fallback});
  const relativeName = (file: string) => path.relative(root,file).split(path.sep).join('/');
  const rules: Rule[] = [];
  let unresolved = 0, remapped = 0, entries = 0, bytes = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let children;
    try { children = readdirSync(dir, {withFileTypes:true}); }
    catch { unresolved++; continue; }
    for (const entry of children) {
      if (++entries > 500000) throw Error('Workspace inventory limit exceeded');
      const file = path.join(dir,entry.name);
      if (entry.isDirectory()) {
        if (!['.git','node_modules','.vscode-test'].includes(entry.name)) pending.push(file);
        continue;
      }
      if (!entry.isFile()) continue;
      if (/\.[ch]$/.test(entry.name)) { local.add(file); add(byName,entry.name,file); continue; }
      const ninja = entry.name === '.ninja_deps';
      if (!ninja && !/\.(?:o|obj|d)$/i.test(entry.name)) continue;
      if (window.exclude?.length && !metadata.matches(relativeName(file))) continue;
      try {
        const stat = statSync(file);
        if (stat.mtimeMs < window.since || stat.mtimeMs >= window.until + 1) continue;
        if (/\.(?:o|obj)$/i.test(entry.name)) { add(objects,entry.name,file); continue; }
        if ((bytes += stat.size) > 32*1024*1024 || stat.size > 8*1024*1024) { unresolved++; continue; }
        const data = readFileSync(file);
        if (ninja) rules.push(...ninjaRules(data,dir));
        else {
          const rule = makeRule(data);
          if (rule) rules.push(rule);
        }
      } catch { unresolved++; }
    }
  }

  const matches: { rule: Rule; relative: string[]; output: string }[] = [];
  const mounts = new Map<string,Set<string>>();
  for (const rule of rules) {
    const possible = [];
    for (const output of objects.get(path.basename(rule.target)) ?? []) {
      const relative = resolveRule(rule,output,local,byName);
      if (!relative) continue;
      // Ninja v4 records nanoseconds on POSIX systems. Reject a replaced object
      // even if another compilation refreshed the shared log in this same window.
      if (process.platform !== 'win32' && rule.mtime && statSync(output,{bigint:true}).mtimeNs > rule.mtime) {
        unresolved++;
        continue;
      }
      possible.push({rule,relative,output});
    }
    if (possible.length !== 1) { if (!rule.cwd || possible.length) unresolved++; continue; }
    matches.push(possible[0]);
    const src = rule.inputs[0];
    if (rule.cwd || !path.isAbsolute(src) || local.has(src) ||
        path.parse(src).name !== path.parse(rule.target).name) continue;
    const candidates = (byName.get(path.basename(src)) ?? []).map(f => path.relative(root,f))
      .filter(f => f.includes(path.sep) && src.endsWith(path.sep + f));
    if (candidates.length !== 1) continue;
    const prefix = src.slice(0,-candidates[0].length);
    if (!mounts.has(prefix)) mounts.set(prefix,new Set());
    mounts.get(prefix)!.add(src);
  }
  // An external SDK header or a single basename is never enough to infer a container mount.
  const prefixes = [...mounts].filter(([,set]) => set.size >= 2).map(([prefix]) => prefix);
  const units: { object: string; source: string; headers: string[] }[] = [];
  for (const {rule,relative,output} of matches) {
    let i = 0, mapped = false;
    const inputs = rule.inputs.filter(s => /\.[ch]$/.test(s)).map(item => {
      let file = path.isAbsolute(item) ? path.normalize(item) : relative[i++];
      if (file.startsWith(real + path.sep)) file = path.join(root,path.relative(real,file));
      if (process.platform === 'darwin' && ('/private' + file).startsWith(root + path.sep)) file = '/private' + file;
      if (!local.has(file) && path.isAbsolute(item) && !rule.cwd) {
        const candidates = prefixes.filter(prefix => file.startsWith(prefix)).map(prefix => path.join(root,file.slice(prefix.length))).filter(f => local.has(f));
        if (candidates.length === 1) { mapped = true; file = candidates[0]; }
      }
      if (!local.has(file)) {
        if (!file.startsWith(root + path.sep)) external.add(file);
        else unresolved++;
        return;
      }
      const name = relativeName(file);
      if (!scope.matches(name)) { blocked.add(name); return; }
      files.add(name);
      return name;
    });
    if (mapped) remapped++;
    if (inputs[0]) units.push({ object: relativeName(output), source: inputs[0],
      headers: [...new Set(inputs.filter((f): f is string => !!f?.endsWith('.h')))].sort() });
  }
  return { files: [...files].sort(), units, unresolved, remapped, blocked: blocked.size, external: external.size };
}
