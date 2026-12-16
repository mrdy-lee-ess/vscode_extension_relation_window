import * as vscode from 'vscode';
import type { WorkspaceIndex } from './workspace';
import type { SymbolRecord } from './model';
import { buildDirectory, resolveBuildUri } from './build-context';

interface MapFile { uri: string; path: string; detail: string; valid: boolean }
export interface LinkMapStatus { mode: string; active?: string; files: MapFile[]; scanning?: boolean; message?: string }
interface LinkMap {
  uri: string; root: string; mtime: number; output: string;
  symbols: Map<string, string>; objects: Set<string>; dependencies: Set<string>;
}
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const normalize = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '');
const mapLimit = 32, pathLimit = 20_000, sizeLimit = 16 * 1024 * 1024;
const ignoredMap = /\/(?:node_modules|\.git|\.vscode-test)\/|\.(?:[cm]?[jt]sx?|css|wasm)\.map$/i;

// GNU ld lists discarded sections and archive references before the live link map.
// Only attach a symbol to an input section that actually contains its address.
function parseMap(text: string, uri: string, root: string, mtime: number): LinkMap | undefined {
  const start = text.search(/^Linker script and memory map[ \t]*\r?$/m);
  if (start < 0) return;
  const symbols = new Map<string, string>(), objects = new Set<string>();
  let output = '', owner = '', first = 0, end = 0, wrapped = false;
  for (const line of text.slice(start).split(/\r?\n/)) {
    if (line.startsWith('OUTPUT(')) {
      output = normalize(/^OUTPUT\((.+)\s+[^\s)]+\)$/.exec(line)?.[1] ?? '');
      break;
    }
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
  if (output && symbols.size) return { uri, root, mtime, output, symbols, objects, dependencies:new Set() };
}

// Resolve only sibling build artifacts. Never open source paths supplied by a MAP or .d file.
async function dependency(map: LinkMap, object: string, sources: string[]) {
  const prefix = map.output.slice(0, map.output.lastIndexOf('/') + 1);
  if (!object.startsWith(prefix)) return;
  const relative = object.slice(prefix.length);
  if (/^\/|:|(?:^|\/)\.\.?(?:\/|$)/.test(relative)) return;
  const dep = vscode.Uri.parse(resolveBuildUri(buildDirectory(map.uri), relative.replace(/\.o$/i, '.d')));
  map.dependencies.add(dep.toString());
  const stat = await vscode.workspace.fs.stat(dep);
  if (stat.size > 1024 * 1024 || stat.mtime > map.mtime) return;
  const text = Buffer.from(await vscode.workspace.fs.readFile(dep)).toString('utf8').replace(/\\\r?\n/g, ' ');
  const rule = /^(.+?):\s+((?:\\ |[^\s])+)/.exec(text);
  if (!rule || normalize(rule[1].replace(/\\ /g, ' ')) !== object) return;
  const path = normalize(rule[2].replace(/\\ /g, ' ')).replace(/^(\.\.\/)+/, '');
  if (!path.includes('/') || !/\.c$/i.test(path)) return;
  const matches = sources.filter(uri => {
    const local = decodeURIComponent(uri.slice(map.root.length));
    return local.slice(1).includes('/') && (path.endsWith(local) || local.endsWith('/' + path));
  });
  if (matches.length === 1) return { uri:matches[0], mtime:stat.mtime };
}

async function matchDefinition(map: LinkMap, caller: string, candidates: SymbolRecord[], sources: string[]) {
  const object = map.symbols.get(candidates[0].name);
  const callerObject = decodeURIComponent(basename(caller)).replace(/\.c$/i, '.o');
  const callers = [...map.objects].filter(path => basename(path) === callerObject);
  if (!object || callers.length !== 1) return { message: 'No unique linked object for this call. Select a definition.' };
  map.dependencies.clear();
  const [from, to] = await Promise.all([callers[0], object].map(path => dependency(map, path, sources)));
  const matches = candidates.filter(s => s.location.uri === to?.uri);
  if (from?.uri !== caller || !to || matches.length !== 1) return { message: 'Cannot verify both sources from .d files. Select a definition.' };
  const [current, source, target] = await Promise.all([map.uri, caller, to.uri].map(uri => vscode.workspace.fs.stat(vscode.Uri.parse(uri))));
  if (current.mtime !== map.mtime || source.mtime > from.mtime || target.mtime > to.mtime ||
      vscode.workspace.textDocuments.some(doc => doc.isDirty && [caller, to.uri, map.uri, ...map.dependencies].includes(doc.uri.toString())))
    return { message: 'MAP may be stale. Save, rebuild the project and rescan.' };
  const location = vscode.workspace.asRelativePath(vscode.Uri.parse(to.uri));
  return { symbol: matches[0], message: `${decodeURIComponent(basename(map.uri))} · ${candidates.length} definitions → 1 linked · ${location}:${matches[0].location.line + 1}` };
}

const storageKey = 'linkMap-v1';
export function registerLinkMaps(context: vscode.ExtensionContext, workspace: WorkspaceIndex) {
  let mode = context.workspaceState.get<string>(storageKey) ?? 'auto';
  let status: LinkMapStatus = { mode, files: [], scanning: true }, active: LinkMap | undefined;
  let revision = 0, disposed = false, timer: ReturnType<typeof setTimeout> | undefined;
  async function scan() {
    if (disposed) return;
    clearTimeout(timer);
    const epoch = ++revision;
    active = undefined;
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
    status = { mode, files, active: active?.uri, message };
    workspace.changed.fire();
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
    mode = value;
    await context.workspaceState.update(storageKey, mode);
    await scan();
  }
  async function match(caller: string, candidates: SymbolRecord[]) {
    const map = active;
    if (!map || !caller.startsWith(map.root + '/') || !/\.c$/i.test(caller) || candidates.length < 2 ||
        !candidates.every(s => s.definition && s.kind === 'function' && s.storage === 'global' && s.name === candidates[0].name)) return;
    try { return await matchDefinition(map, caller, candidates, workspace.buildSourceUris.filter(uri => uri.startsWith(map.root + '/'))); }
    catch { return { message: 'MAP or .d files unavailable. Rebuild or select a definition.' }; }
  }
  function schedule(uri?: vscode.Uri) {
    if (mode === 'off' || (uri && ignoredMap.test(uri.path))) return;
    revision++; active = undefined;
    if (!status.scanning) { status = { mode, files: [], scanning:true }; workspace.changed.fire(); }
    clearTimeout(timer); timer = setTimeout(scan, 400);
  }
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.[mM][aA][pP]');
  function recheck(uri: vscode.Uri) {
    if (!active?.dependencies.has(uri.toString())) return;
    status = { ...status }; workspace.changed.fire();
  }
  const deps = vscode.workspace.createFileSystemWatcher('**/*.[dD]');
  const subscriptions = [deps, deps.onDidCreate(recheck), deps.onDidChange(recheck), deps.onDidDelete(recheck),
    watcher, watcher.onDidCreate(schedule), watcher.onDidChange(schedule), watcher.onDidDelete(schedule),
    vscode.workspace.onDidChangeWorkspaceFolders(() => schedule())];
  const service = { get status() { return status; }, ready:workspace.ready.then(scan), scan, match, select,
    dispose() { disposed = true; clearTimeout(timer); subscriptions.forEach(s => s.dispose()); } };
  context.subscriptions.push(service);
  return service;
}
