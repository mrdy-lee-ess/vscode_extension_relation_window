import * as vscode from 'vscode';
import type { WorkspaceIndex } from './workspace';
import type { GraphLinks, SymbolRecord } from './model';
import { buildDirectory, canonicalBuildUri, resolveBuildUri } from './build-context';

interface MapFile { uri: string; path: string; detail: string; valid: boolean }
export interface LinkMapStatus {
  mode: string; active?: string; files: MapFile[]; scanning?: boolean; message?: string;
  verifying?: boolean; linkedSources?: number; linkedSymbols?: number; verificationIssue?: string;
  compiledSources?: number; includedHeaders?: number;
}
interface LinkMap {
  uri: string; root: string; mtime: number; output: string;
  symbols: Map<string, string>; objects: Set<string>; loads: Set<string>; dependencies: Set<string>;
  // A null result records an exhausted I/O budget until a build artifact changes.
  rules?: Rule[] | null; generation?: number; sources?: Promise<Map<string, LinkedSource> | undefined>;
}
interface Rule { object: string; dep: string; path: string; mtime: number; prerequisites: string }
interface LinkedSource { uri: string; rule: Rule; anchor?: LinkedSource; headers?: string[] }
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const normalize = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '');
const mapLimit = 32, pathLimit = 20_000, sizeLimit = 16 * 1024 * 1024, objectLimit = 2048;
const ignoredMap = /\/(?:node_modules|\.git|\.vscode-test)\/|\.(?:[cm]?[jt]sx?|css|wasm)\.map$/i;

// GNU ld lists discarded sections and archive references before the live link map.
// Only attach a symbol to an input section that actually contains its address.
function parseMap(text: string, uri: string, root: string, mtime: number): LinkMap | undefined {
  const start = text.search(/^Linker script and memory map[ \t]*\r?$/m);
  if (start < 0) return;
  const symbols = new Map<string, string>(), objects = new Set<string>(), loads = new Set<string>();
  let output = '', owner = '', first = 0, end = 0, wrapped = false;
  for (const line of text.slice(start).split(/\r?\n/)) {
    if (line.startsWith('OUTPUT(')) {
      output = normalize(/^OUTPUT\((.+)\s+[^\s)]+\)$/.exec(line)?.[1] ?? '');
      break;
    }
    const load = /^LOAD\s+(.+?\.o)\s*$/.exec(line);
    if (load && loads.size <= objectLimit) loads.add(normalize(load[1]));
    const section = /^\s+\.text(?:\.\S+)?\s+(0x[\da-f]+)\s+(0x[\da-f]+)\s+(.+?\.o)\s*$/i.exec(line) ??
      (wrapped ? /^\s+(0x[\da-f]+)\s+(0x[\da-f]+)\s+(.+?\.o)\s*$/i.exec(line) : null);
    wrapped = /^\s+\.text(?:\.\S+)?\s*$/.test(line);
    if (section) {
      first = Number(section[1]); end = first + Number(section[2]); owner = normalize(section[3]);
      if (end > first) objects.add(owner);
      continue;
    }
    const symbol = /^\s+(0x[\da-f]+)\s+([a-z_]\w*)\s*$/i.exec(line);
    if (!symbol) { owner = ''; continue; }
    if (!owner || Number(symbol[1]) < first || Number(symbol[1]) >= end) continue;
    const name = symbol[2];
    symbols.set(name, symbols.has(name) && symbols.get(name) !== owner ? '' : owner);
  }
  if (output && symbols.size) return { uri, root, mtime, output, symbols, objects, loads, dependencies:new Set() };
}

// Resolve only sibling build artifacts. Never open source paths supplied by a MAP or .d file.
async function dependency(map: LinkMap, object: string, budget: { bytes: number }, current: () => boolean) {
  const prefix = map.output.slice(0, map.output.lastIndexOf('/') + 1);
  if (!object.startsWith(prefix)) return;
  const relative = object.slice(prefix.length);
  if (/^\/|:|(?:^|\/)\.\.?(?:\/|$)/.test(relative)) return;
  const directory = buildDirectory(map.uri), file = resolveBuildUri(directory, relative.replace(/\.o$/i, '.d'));
  if (!file.startsWith(directory + '/')) return;
  const dep = vscode.Uri.parse(file);
  map.dependencies.add(dep.toString());
  const stat = await vscode.workspace.fs.stat(dep);
  if (!current() || stat.size > 1024 * 1024 || stat.mtime > map.mtime || (budget.bytes += stat.size) > sizeLimit) return;
  const text = Buffer.from(await vscode.workspace.fs.readFile(dep)).toString('utf8').replace(/\\\r?\n/g, ' ');
  // Keep just the first rule. GCC -MP may add unrelated phony targets.
  const line = text.split(/\r?\n|#/, 1)[0];
  const rule = /^(.+?):[ \t]+((?:\\ |[^\s])+)/.exec(line);
  if (!rule || normalize(rule[1].replace(/\\ /g, ' ')) !== object) return;
  const path = normalize(rule[2].replace(/\\ /g, ' '));
  if (/\.c$/i.test(path)) return { object, dep:dep.toString(), path, mtime:stat.mtime, prerequisites:line.slice(rule[0].length) };
}

// Bound concurrent workspace I/O and preserve linker order even if reads finish out of order.
async function collect<T, R>(items: T[], current: () => boolean, visit: (item: T) => Promise<R | undefined>) {
  const values: R[] = [];
  for (let i = 0; i < items.length; i += 16) {
    if (!current()) return;
    const batch = await Promise.allSettled(items.slice(i, i + 16).map(visit));
    for (const result of batch) if (result.status === 'fulfilled' && result.value !== undefined) values.push(result.value);
  }
  return values;
}
async function readRules(map: LinkMap, objects: Set<string>, current: () => boolean, inputs = false) {
  if (objects.size > objectLimit) return null;
  const budget = { bytes:0 };
  const rules = await collect([...objects], current, object => dependency(map, object, budget, current));
  if (budget.bytes > sizeLimit) return null;
  if (!inputs || !rules || map.loads.size > objectLimit) return rules;
  const extra = [...map.loads].filter(object => !objects.has(object));
  if (objects.size + extra.length > objectLimit) return rules;
  const optional = await collect(extra, current, object => dependency(map, object, budget, current));
  return optional && budget.bytes <= sizeLimit ? rules.concat(optional) : rules;
}

const absolutePath = /^(?:[a-z]:)?\//i;
// A malformed prerequisite is not evidence about the other inputs. GCC
// emits paths (including UNC shares), not URLs with credentials or schemes.
function prerequisiteUri(base: string, name: string) {
  if (/^[a-z][\w+.-]*:\/\//i.test(name)) return;
  try { return canonicalBuildUri(resolveBuildUri(base, name)); }
  catch { return; }
}
const parentPrefix = /^(?:\.\.\/)+/;
function pathBase(uri: string, path: string) {
  const parts = path.split('/');
  if (absolutePath.test(path) || parts.some(part => !part || part === '..' || part === '.')) return;
  const base = new URL('../'.repeat(parts.length - 1) + '.', uri).href;
  if (prerequisiteUri(base,path) === canonicalBuildUri(uri)) return base;
}

// Verify the compilation directory using both sides of the .d rule. Absolute
// sources may instead share a known prefix with headers (../../out/x.o and
// ../../include/x.h). A suffix match alone cannot prove a new build input.
function inputBase(source: LinkedSource) {
  const { rule, uri } = source;
  const object = canonicalBuildUri(rule.dep.replace(/\.d$/i, '.o'));
  const cwd = pathBase(uri, rule.path);
  if (cwd && prerequisiteUri(cwd,rule.object) === object) return { directory:cwd, prefix:'' };
  const prefix = rule.object.match(parentPrefix)?.[0] ?? '';
  const directory = pathBase(object, rule.object.slice(prefix.length));
  if (absolutePath.test(rule.path)) {
    if (prerequisiteUri(uri,rule.path) === canonicalBuildUri(uri)) return { directory, prefix };
  } else if (directory && prefix && rule.path.startsWith(prefix) &&
      prerequisiteUri(directory,'./' + rule.path.slice(prefix.length)) === canonicalBuildUri(uri)) {
    return { directory, prefix };
  }
}

function headerInputs(rule: Rule, base: NonNullable<ReturnType<typeof inputBase>>,
    indexed: Map<string,string>, cache: Map<string,string | undefined>) {
  const result: string[] = [];
  for (const word of rule.prerequisites.matchAll(/(?:\\ |[^\s])+/g)) {
    const path = normalize(word[0].replace(/\\ /g,' '));
    if (!/\.h$/i.test(path) || /[$|]/.test(path)) continue;
    const absolute = absolutePath.test(path);
    if (!absolute && (!base.directory || !path.startsWith(base.prefix))) continue;
    const directory = absolute ? 'file:///' : base.directory!;
    const name = absolute ? path : './' + path.slice(base.prefix.length);
    const key = directory + '\n' + name;
    if (!cache.has(key)) {
      const uri = prerequisiteUri(absolute ? rule.dep : directory,name);
      cache.set(key,uri && indexed.get(uri));
    }
    const uri = cache.get(key);
    if (uri) result.push(uri);
  }
  return result;
}

async function linkSources(map: LinkMap, uris: string[], current: () => boolean, direct?: Set<string>) {
  const cachedRules = direct ? undefined : map.rules;
  const rules = cachedRules === undefined ? await readRules(map, direct ?? map.objects, current, !direct) : cachedRules;
  if (!current()) return;
  if (!direct) map.rules = rules;
  if (!rules) return;
  const sources = new Map<string, { uri:string; local:string }[]>();
  const headers = new Map<string,string>();
  for (const uri of uris) {
    if (!uri.startsWith(map.root + '/')) continue;
    if (!direct && /\.h$/i.test(uri)) headers.set(canonicalBuildUri(uri),uri);
    if (!/\.c$/i.test(uri)) continue;
    const local = decodeURIComponent(uri.slice(map.root.length)), name = basename(local);
    if (!sources.has(name)) sources.set(name, []);
    sources.get(name)!.push({ uri, local });
  }
  const linked = new Map<string, LinkedSource>();
  const roots = new Map<string, { directory:string; anchor:LinkedSource; directories:Set<string> } | null>();
  const workspace = canonicalBuildUri(map.root).replace(/\/$/, '') + '/';
  for (const rule of rules) {
    const path = rule.path.replace(/^(\.\.\/)+/, '');
    if (!path.includes('/') || /^[a-z][\w+.-]*:\/\//i.test(path)) continue;
    // Never substitute a shorter suffix for an explicit path inside the workspace.
    const absolute = absolutePath.test(rule.path) ? prerequisiteUri(map.root, rule.path) : undefined;
    if (absolutePath.test(rule.path) && !absolute) continue;
    if (rule.path.startsWith('//') && !absolute?.startsWith(workspace)) continue;
    const matches = sources.get(basename(path))?.filter(({ uri, local }) =>
      absolute?.startsWith(workspace) ? canonicalBuildUri(uri) === absolute :
      local.slice(1).includes('/') && (path.endsWith(local) || local.endsWith('/' + path)));
    if (matches?.length !== 1) continue;
    const { uri, local } = matches[0], anchor = { uri, rule };
    linked.set(rule.object, anchor);
    if (!map.objects.has(rule.object)) continue;
    // A mirrored relative path (obj/app/sub/a.o ← sub/a.c) ties obj/app/ to one source directory.
    if (rule.path !== path || !rule.object.endsWith('/' + path.replace(/\.c$/i, '.o')) || !local.endsWith('/' + path)) continue;
    const prefix = rule.object.slice(0, -path.length), directory = local.slice(0, -path.length);
    if (!roots.has(prefix)) roots.set(prefix, { directory, anchor, directories:new Set([directory]) });
    else if (roots.get(prefix)?.directory !== directory) roots.set(prefix, null);
  }
  // External libraries can share the object tree. They conflict only if they also contain the bare source.
  for (const [object, source] of linked) {
    if (!map.objects.has(object)) continue;
    const local = decodeURIComponent(source.uri.slice(map.root.length));
    for (let i = object.indexOf('/'); i >= 0; i = object.indexOf('/', i + 1)) {
      const prefix = object.slice(0, i + 1), root = roots.get(prefix);
      if (!root) continue;
      const relative = object.slice(i + 1).replace(/\.o$/i, '.c');
      if (local.endsWith('/' + relative)) root.directories.add(local.slice(0, -relative.length));
    }
  }
  for (const rule of rules) {
    if (direct || rule.path.includes('/') || basename(rule.object) !== rule.path.replace(/\.c$/i, '.o')) continue;
    const prefix = rule.object.slice(0, -rule.path.length), root = roots.get(prefix);
    if (!root || basename(prefix.slice(0, -1)) !== basename(root.directory.slice(0, -1))) continue;
    const matches = sources.get(rule.path)?.filter(s => root.directories.has(s.local.slice(0, -rule.path.length)));
    if (matches?.length === 1 && matches[0].local === root.directory + rule.path)
      linked.set(rule.object, { uri:matches[0].uri, rule, anchor:root.anchor });
  }
  const fresh = new Set(await collect([...linked.values()], current, async source => {
    if ((await vscode.workspace.fs.stat(vscode.Uri.parse(source.uri))).mtime > source.rule.mtime) return;
    if (!current()) return;
    if (cachedRules && (await vscode.workspace.fs.stat(vscode.Uri.parse(source.rule.dep))).mtime !== source.rule.mtime) return;
    return source;
  }));
  if (!current()) return;
  for (const [object, source] of linked)
    if (!fresh.has(source) || source.anchor && !fresh.has(source.anchor)) linked.delete(object);
  const candidates = new Set<string>(), resolved = new Map<string,string | undefined>();
  for (const [object,source] of linked) {
    const base = inputBase(source);
    if (!base) {
      if (!map.objects.has(object)) linked.delete(object);
      continue;
    }
    if (!headers.size) continue;
    source.headers = headerInputs(source.rule,base,headers,resolved);
    for (const uri of source.headers) candidates.add(uri);
  }
  if (candidates.size) {
    const times = new Map(await collect([...candidates], current, async uri =>
      [uri,(await vscode.workspace.fs.stat(vscode.Uri.parse(uri))).mtime] as const));
    if (!current()) return;
    for (const source of linked.values())
      source.headers = source.headers?.filter(uri => (times.get(uri) ?? Infinity) <= source.rule.mtime);
  }
  return linked;
}

export const linkMapStorageKey = 'linkMap-v1';
export function registerLinkMaps(context: vscode.ExtensionContext, workspace: WorkspaceIndex, onSelect?:()=>Promise<void>) {
  let mode = context.workspaceState.get<string>(linkMapStorageKey) ?? 'auto';
  let status: LinkMapStatus = { mode, files: [], scanning: true }, active: LinkMap | undefined;
  let revision = 0, observedGeneration = workspace.generation, disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
  const dirtySources = new Set<string>();
  function clearActive() {
    dirtySources.clear();
    clearTimeout(timer);
    active = undefined;
    workspace.setLinkedSources?.(new Set());
  }
  async function scan() {
    if (disposed) return;
    clearActive();
    const epoch = ++revision;
    if (mode === 'off') {
      status = { mode, files: [], message: 'MAP matching is off.' }; workspace.changed.fire(); return;
    }
    status = { mode, files: [], scanning: true }; workspace.changed.fire();
    const files: MapFile[] = [];
    let message: string | undefined, found: LinkMap | undefined, valid = 0;
    try {
      const paths = new Set<string>();
      if (mode !== 'auto') paths.add(mode);
      // Only null bypasses files.exclude, which often hides the output directory.
      const uris = await vscode.workspace.findFiles('**/*.[mM][aA][pP]', null, pathLimit);
      for (const uri of uris) if (!ignoredMap.test(uri.path)) paths.add(uri.toString());
      let limited = paths.size > mapLimit || uris.length === pathLimit;
      let bytes = 0, incomplete = false;
      for (const path of [...paths].slice(0, mapLimit)) {
        if (disposed || epoch !== revision) return;
        const uri = vscode.Uri.parse(path), folder = vscode.workspace.getWorkspaceFolder(uri);
        const file = { uri:path, path:vscode.workspace.asRelativePath(uri), detail:'Missing or unreadable MAP', valid:false };
        files.push(file);
        if (!folder || !/\.map$/i.test(uri.path)) continue;
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.size > sizeLimit || bytes + stat.size > 4 * sizeLimit) {
            limited = true; file.detail = 'MAP scan size limit reached'; continue;
          }
          bytes += stat.size;
          const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
          const map = parseMap(text, path, folder.uri.toString().replace(/\/$/, ''), stat.mtime);
          if (!map) {
            incomplete ||= text.includes('Linker script and memory map');
            file.detail = 'No supported GNU ld symbols'; continue;
          }
          valid++; file.valid = true; file.detail = `${map.symbols.size} symbols · ${map.objects.size} objects`;
          if (mode === path || mode === 'auto') found = map;
        } catch { incomplete = true; }
      }
      if (mode !== 'auto' && !found) message = 'Selected MAP unavailable. Rebuild or choose another file.';
      else if (mode === 'auto' && (limited || incomplete || valid > 1)) {
        found = undefined;
        message = limited ? 'Scan limit reached. Choose a MAP file.' :
          incomplete ? 'Incomplete or unreadable MAP. Rescan after building or choose a file.' : 'Multiple builds found. Apply the MAP for your target.';
      } else if (!found) message = 'No usable MAP found. Build the project or browse for a GNU ld MAP.';
    } catch (error) { found = undefined; message = `MAP discovery failed. ${String(error)}`; }
    if (disposed || epoch !== revision) return;
    active = found;
    observedGeneration = workspace.generation;
    status = { mode, files, active: active?.uri, message, verifying:!!active };
    workspace.changed.fire();
    if (active) await verifyMembership(active);
  }
  async function select(value: string) {
    if (value === 'browse') {
      const file = (await vscode.window.showOpenDialog({ title:'Choose a GNU ld MAP file', filters:{ 'Linker MAP':['map','MAP'] }, canSelectMany:false }))?.[0];
      if (!file) return;
      if (!vscode.workspace.getWorkspaceFolder(file) || !/\.map$/i.test(file.path)) {
        await vscode.window.showErrorMessage('Choose a MAP inside an open workspace folder.'); return;
      }
      value = file.toString();
    } else if (value !== 'auto' && value !== 'off' && !status.files.some(f => f.valid && f.uri === value)) return;
    if (disposed) return;
    mode = value;
    const saved=context.workspaceState.update(linkMapStorageKey,mode);
    await Promise.all([scan(),saved.then(()=>!disposed && mode===value ? onSelect?.() : undefined)]);
  }
  // A superseded scan may still be waiting for its current batch. Queue the
  // next scan behind it so generations and MAP selections share the I/O bound.
  let reads = Promise.resolve();
  async function verified(map: LinkMap, options: { inputs?: boolean; caller?: string; target?: string } = {}) {
    const { caller, target } = options;
    const generation = workspace.generation;
    if (map.generation !== generation) { map.generation = generation; map.sources = undefined; }
    const isCurrent = (): boolean => !disposed && active === map && pending === map.sources && generation === workspace.generation;
    function load(direct?: Set<string>) {
      const next = reads.then(() => isCurrent() ? linkSources(map, workspace.buildSourceUris, isCurrent, direct) : undefined);
      reads = next.then(() => {}, () => {});
      return next;
    }
    const pending = map.sources ??= load();
    let linked = await pending;
    if (!isCurrent()) return;
    // Beyond the graph budget, retain the two-object editor lookup with explicit source paths only.
    if (!linked && caller && target) {
      const name = decodeURIComponent(basename(caller)).replace(/\.c$/i, '.o');
      const callers = [...map.objects].filter(path => basename(path) === name);
      if (callers.length === 1) linked = await load(new Set([callers[0], target]));
    }
    if (!linked || !isCurrent()) return;
    const current = await Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.parse(map.uri))).catch(() => undefined);
    if (!isCurrent()) return;
    if (current?.mtime !== map.mtime) {
      if (status.compiledSources) schedule();
      return;
    }
    const dirty = new Set(vscode.workspace.textDocuments.filter(doc => doc.isDirty).map(doc => doc.uri.toString()));
    if (options.inputs) {
      dirtySources.clear();
      for (const uri of dirty) if (uri.startsWith(map.root + '/') && /\.[ch]$/i.test(uri)) dirtySources.add(uri);
    }
    if (dirty.has(map.uri)) return;
    const clean = (source: LinkedSource) => !dirty.has(source.uri) && !dirty.has(source.rule.dep);
    return new Map([...linked].filter(([object,source]) =>
      (options.inputs || map.objects.has(object)) && clean(source) && (!source.anchor || clean(source.anchor))));
  }
  // LOAD and a current .d file prove an input, not a live code section.
  // Only the latter can disambiguate calls or constrain graph traversal.
  async function verifyMembership(map: LinkMap) {
    const before = status;
    const linked = await verified(map, { inputs:true }).catch(() => undefined);
    if (disposed || active !== map || before !== status) return;
    const sources = new Set<string>(), inputs = new Set<string>(), compiled = new Set<string>();
    let linkedSymbols = 0, liveObjects = 0;
    if (linked) {
      for (const [object,source] of linked) {
        compiled.add(source.uri);
        if (map.objects.has(object)) { sources.add(source.uri); liveObjects++; }
        for (const header of source.headers ?? []) if (!dirtySources.has(header)) inputs.add(header);
      }
      for (const object of map.symbols.values()) if (linked.has(object)) linkedSymbols++;
    }
    let verificationIssue: string | undefined;
    if (map.objects.size > objectLimit) verificationIssue = 'MAP object limit reached.';
    else if (!linked) verificationIssue = 'MAP verification unavailable. Check for unsaved changes or stale build files.';
    else if (liveObjects < map.objects.size) verificationIssue = `Verified .d and C source matches for ${liveObjects} of ${map.objects.size} objects.`;
    const includedHeaders = inputs.size;
    for (const uri of compiled) if (!sources.has(uri)) inputs.add(uri);
    workspace.setLinkedSources?.(sources,inputs);
    status = { ...status, verifying:false, linkedSources:sources.size, linkedSymbols, compiledSources:compiled.size, includedHeaders, verificationIssue };
    workspace.changed.fire();
  }
  async function graphLinks(): Promise<GraphLinks | undefined> {
    const map = active;
    if (!map) return;
    const linked = await verified(map).catch(() => undefined);
    if (!linked) return;
    const symbols: GraphLinks['symbols'] = [];
    for (const [name, object] of map.symbols) {
      const source = linked.get(object);
      if (source) symbols.push([name, source.uri]);
    }
    return { root:map.root, sources:[...new Set([...linked.values()].map(source => source.uri))], symbols };
  }
  async function match(caller: string, candidates: SymbolRecord[]) {
    const map = active;
    if (!map || !caller.startsWith(map.root + '/') || !/\.c$/i.test(caller) || candidates.length < 2 ||
        !candidates.every(s => s.definition && s.kind === 'function' && s.storage === 'global' && s.name === candidates[0].name)) return;
    const object = map.symbols.get(candidates[0].name);
    if (!object) return { message: 'No unique linked object for this call. Select a definition.' };
    // Publishing verification counts changes the status without changing the evidence.
    const before = revision;
    const current = () => active === map && revision === before;
    function revokeStaleEvidence() {
      if (current() && (status.linkedSources || status.verifying)) invalidate();
    }
    try {
      const linked = await verified(map, { caller, target:object });
      const from = linked && [...linked.values()].find(source => source.uri === caller), to = linked?.get(object);
      const matches = candidates.filter(s => s.location.uri === to?.uri);
      if (!from || !to || matches.length !== 1) return { message: 'Cannot verify both sources from .d files. MAP may be stale. Select a definition.' };
      const checks = await Promise.all([...new Set([from, to, from.anchor, to.anchor])].map(async source => {
        if (!source) return true;
        const [file, dep] = await Promise.all([source.uri, source.rule.dep].map(uri => vscode.workspace.fs.stat(vscode.Uri.parse(uri))));
        return dep.mtime === source.rule.mtime && file.mtime <= dep.mtime;
      }));
      if (!checks.every(Boolean) || !current() || map.generation !== workspace.generation) {
        revokeStaleEvidence();
        return { message: 'MAP may be stale. Save, rebuild the project and rescan.' };
      }
      const location = vscode.workspace.asRelativePath(vscode.Uri.parse(to.uri));
      return { symbol: matches[0], message: `${decodeURIComponent(basename(map.uri))} · ${candidates.length} definitions → 1 linked · ${location}:${matches[0].location.line + 1}` };
    }
    catch {
      revokeStaleEvidence();
      return { message: 'MAP or .d files unavailable. Rebuild or select a definition.' };
    }
  }
  function schedule(uri?: vscode.Uri) {
    if (disposed || mode === 'off' || (uri && ignoredMap.test(uri.path))) return;
    revision++; clearActive();
    if (!status.scanning) { status = { mode, files: [], scanning:true }; workspace.changed.fire(); }
    timer = setTimeout(scan, 400);
  }
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.[mM][aA][pP]');
  function invalidate(reason?: string) {
    const map = active;
    if (!map) return;
    revision++;
    observedGeneration = workspace.generation;
    if (reason !== 'editor-change') map.sources = undefined;
    // Clear the old evidence synchronously, coalescing rebuilds and editor bursts.
    const notify = !status.verifying;
    status = { mode, active:map.uri, files:status.files, verifying:true };
    workspace.setLinkedSources?.(new Set());
    clearTimeout(timer);
    timer = setTimeout(() => void verifyMembership(map), 150);
    if (notify) workspace.changed.fire();
  }
  function recheck(uri: vscode.Uri) {
    if (!active?.dependencies.has(uri.toString())) return;
    active.rules = undefined; invalidate();
  }
  const deps = vscode.workspace.createFileSystemWatcher('**/*.[dD]');
  const subscriptions = [deps, deps.onDidCreate(recheck), deps.onDidChange(recheck), deps.onDidDelete(recheck),
    watcher, watcher.onDidCreate(schedule), watcher.onDidChange(schedule), watcher.onDidDelete(schedule),
    vscode.workspace.onDidChangeWorkspaceFolders(() => schedule())];
  if (workspace.sourceChanged) subscriptions.push(workspace.sourceChanged.event(invalidate));
  if (workspace.changed.event) subscriptions.push(workspace.changed.event(() => {
    if (active && observedGeneration !== workspace.generation) invalidate();
  }));
  function editorChanged(document: vscode.TextDocument, edited = false) {
    const uri = document.uri.toString();
    if (active?.uri === uri || (document.isDirty && active?.dependencies.has(uri))) invalidate('editor-change');
    // A restored editor or a dirty-state change can arrive without the source index's edit event.
    else if (!edited && active && uri.startsWith(active.root + '/') && /\.[ch]$/i.test(uri)) invalidate(document.isDirty ? 'editor-change' : undefined);
    else if (!document.isDirty) recheck(document.uri);
  }
  if (vscode.workspace.onDidChangeTextDocument) subscriptions.push(vscode.workspace.onDidChangeTextDocument(event =>
    editorChanged(event.document, !!event.contentChanges?.length)));
  if (vscode.workspace.onDidOpenTextDocument) subscriptions.push(vscode.workspace.onDidOpenTextDocument(document => {
    if (document.isDirty) editorChanged(document);
  }));
  if (vscode.workspace.onDidSaveTextDocument) subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
    if (active?.uri === document.uri.toString()) schedule();
    else recheck(document.uri);
  }));
  if (vscode.workspace.onDidCloseTextDocument) subscriptions.push(vscode.workspace.onDidCloseTextDocument(document => {
    if (active?.uri === document.uri.toString()) invalidate();
    else if (dirtySources.delete(document.uri.toString())) invalidate('editor-change');
    else recheck(document.uri);
  }));
  const service = { get status() { return status; }, ready:workspace.ready.then(scan), scan, match, graphLinks, select,
    dispose() { disposed = true; clearActive(); status = { mode, files:[] }; subscriptions.forEach(s => s.dispose()); } };
  context.subscriptions.push(service);
  return service;
}
