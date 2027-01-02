import { createHash } from 'node:crypto';

export interface BuildEvidence { uri: string; line: number; expression: string }
export interface BuildIssue { code: string; message: string; evidence?: BuildEvidence }
export interface BuildFileSystem {
  readText(uri: string): Promise<string | undefined>;
  exists?(uri: string): Promise<boolean>;
  list(uri: string): Promise<readonly { uri: string; kind: 'file' | 'directory' | 'link' }[]>;
}
export interface BuildEntry {
  id: string; rootUri: string; entryUri: string; cwdUri: string;
  dialect: 'sh' | 'cmd' | 'make' | 'compilation-database' | 'make-output'; args: string[]; evidence: BuildEvidence[];
}
export function buildEntryDialect(uri: string): BuildEntry['dialect'] {
  if (/\.(?:log|txt)$/i.test(uri)) return 'make-output';
  return /\/compile_commands\.json$/i.test(uri) ? 'compilation-database' : /\.(bat|cmd)$/i.test(uri) ? 'cmd' : /\.sh$/i.test(uri) ? 'sh' : 'make';
}
export interface BuildDiscovery {
  entries: BuildEntry[]; candidates: string[]; dependencies: string[]; missingCandidates: string[]; issues: BuildIssue[];
  counts: { directories: number; filesRead: number; bytesRead: number };
}
export interface CompileInvocation {
  profileId: string; sourceUri: string; outputUri?: string; cwdUri: string; argv: string[];
  dialect: 'posix' | 'windows'; evidence: BuildEvidence[];
}
export interface CompileUnitContext extends CompileInvocation {
  id: string; fingerprint: string; compiler: 'gcc' | 'diab' | 'unknown'; status: 'resolved' | 'partial' | 'conflicting';
  membership: 'included' | 'excluded' | 'unknown'; builtins: 'known' | 'partial' | 'unknown';
  tables?: import('./compiler-lines').CompilerTables;
  emitted?: number[];
  macroConditions?: [number,boolean][];
  macroActions: { kind: 'define' | 'undef'; name: string; replacement?: string }[];
  includeSearch: { kind: 'quote' | 'user' | 'system' | 'after'; uri: string }[];
  forcedInputs: { kind: 'macros' | 'header'; uri: string }[];
  dependencies: { uri: string; digest: string }[]; issues: BuildIssue[];
}
export interface BuildProfile {
  id: string; entry: BuildEntry; fingerprint: string; units: CompileUnitContext[];
  coverage: 'complete' | 'partial' | 'unknown'; dependencies: { uri: string; digest: string }[];
  unresolvedArtifacts?: string[];
  observed?: boolean;
  observedTarget?: string;
  conditionInputs?: [string,string][];
  relevantEnvironment: string[]; issues: BuildIssue[];
}
export interface BuildEpoch { profileId: string; fingerprint: string; contextRevision: number; sourceRevision: number }
export interface BuildSourceScope { rootUri: string; files?:string[]; include: string[]; exclude: string[]; nocase?: boolean }
// Standard embedded GCC specs leave driver defaults unknown. Any other gap
// (including a missing response file) can change the explicit options themselves.
export function canUseCompileOptions(unit: CompileUnitContext): boolean {
  return unit.membership === 'included' && (unit.status === 'resolved' ||
    unit.compiler === 'gcc' && unit.status === 'partial' && unit.issues.length > 0 &&
    unit.issues.every(issue => issue.code === 'gcc-driver-specs'));
}
export function countUsableCompileCommands(profile: BuildProfile, sourceUris: readonly string[]): number {
  if (!profile.units.length) return 0;
  const sources = new Set(sourceUris.map(uri => canonicalBuildUri(uri)));
  return profile.units.filter(unit => canUseCompileOptions(unit) && sources.has(canonicalBuildUri(unit.sourceUri))).length;
}

// Observed RBMS Diab 5.9.6.7 option forms. Target/dialect builtins remain unknown.
const diabCompileOptions = new Set([
  '-tPPCE200Z4251N3VES:simple', '-Xdialect-ansi', '-XO', '-Xsize-opt',
  '-Xsmall-data=0', '-Xaddr-sconst=0x11', '-Xaddr-sdata=0x11', '-Xno-common', '-Xnested-interrupts',
  '-Xdebug-dwarf2', '-Xdebug-local-all', '-Xdebug-local-cie', '-Xdebug-struct-all', '-Xforce-declarations',
  '-ee1481', '-ei1827', '-ei1711', '-ei1546', '-ei1606', '-ei1824', '-Xmacro-undefined-warn',
  '-W:as:,-l', '-Wa,-Xisa-vle', '-Xmake-dependency=4', '-Xlint=0x50', '-Xstop-on-warning'
]);
function recognizedCompileOption(compiler: 'gcc' | 'diab', arg: string): boolean {
  if (compiler === 'diab') return diabCompileOptions.has(arg) || /^(?:-c|-S|-E|-g\d*|-O\d*|-w)$/.test(arg);
  // -Wp,... forwards arbitrary arguments to the preprocessor.
  return arg === '-save-temps=obj' || /^(?:-c|-S|-E|-g\w*|-O\w*|-pedantic|-pipe|-M(?:D|MD|P)?)$/.test(arg) ||
    /^-W(?!p,)[\w=,-]*$/.test(arg) || /^-std=[\w+]+$/.test(arg) || /^-m[\w=.+-]+$/.test(arg) ||
    /^-Wa,-alms=[^,]+$/.test(arg) || /^-f(?:align-functions=\d+|short-enums)$/.test(arg) ||
    // Remaps builtin file names only. The replacement may be empty.
    /^-fmacro-prefix-map=[^=\0\r\n]+=[^\0\r\n]*$/.test(arg) ||
    /^-f(?:no-)?(?:un)?signed-(?:char|bitfields)$/.test(arg) ||
    /^-f(?:no-)?(?:builtin|common|strict-aliasing|function-sections|data-sections|omit-frame-pointer|unwind-tables|asynchronous-unwind-tables)$/.test(arg);
}
export function fingerprintBuildInput(value: unknown): string {
  const normalize = (item: unknown): unknown => Array.isArray(item) ? item.map(normalize) : item && typeof item === 'object'
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, normalize(child)])) : item;
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}
export function sameBuildEpoch(a: BuildEpoch, b: BuildEpoch) {
  return a.profileId === b.profileId && a.fingerprint === b.fingerprint && a.contextRevision === b.contextRevision && a.sourceRevision === b.sourceRevision;
}
export function buildDirectory(uri: string) { return new URL('.', uri).href.replace(/\/$/, ''); }
export function canonicalBuildUri(uri:string,nocase=process.platform==='win32') {
  const url=new URL(uri),segments=url.pathname.split('/').map(segment=>encodeURIComponent(decodeURIComponent(segment)));
  const drive=/^[A-Za-z]%3A$/i.test(segments[1]??'');
  if(drive)segments[1]=segments[1].slice(0,1).toLowerCase()+':';
  url.pathname=segments.join('/');
  if(nocase||drive)url.pathname=url.pathname.toLowerCase();
  return url.href;
}
export function resolveBuildUri(cwd: string, name: string) {
  if (/^[a-z][\w+.-]*:\/\//i.test(name)) return new URL(name).href.replace(/\/$/, '');
  // The remaining input is a filesystem path, including literal URI delimiters.
  name = name.replace(/\\/g, '/').replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
  if (/^[A-Za-z]:\//.test(name)) return new URL('file:///' + name).href.replace(/\/$/, '');
  if (name.startsWith('//')) return new URL('file:' + name).href.replace(/\/$/, '');
  return new URL(name, cwd.replace(/\/$/, '') + '/').href.replace(/\/$/, '');
}
// This is tokenization only: no shell expansion, substitution or process execution.
export function splitBuildWords(text: string, dialect: 'posix' | 'windows' = 'posix', rejectShellEffects = false): string[] | undefined {
  const words: string[] = []; let word = '', quote = '', started = false;
  for (let n = 0; n < text.length; n++) {
    let c = text[n];
    if (dialect === 'windows' && c === '\\') {
      const start = n;
      while (text[n + 1] === '\\') n++;
      const count = n - start + 1, beforeQuote = text[n + 1] === '"';
      word += '\\'.repeat(beforeQuote ? Math.floor(count / 2) : count);
      started = true;
      if (!beforeQuote) continue;
      c = text[++n];
      if (count % 2) { word += '"'; continue; }
    }
    if (dialect === 'windows' && c === '"' && quote && text[n + 1] === '"') {
      word += '"'; n++; continue;
    }
    if (c === '\\' && dialect === 'posix' && quote !== "'" && n + 1 < text.length &&
      (!quote || /[\s"\\$`]/.test(text[n + 1]))) { word += text[++n]; started = true; continue; }
    if ((c === '"' || (c === "'" && dialect === 'posix')) && (!quote || quote === c)) { quote = quote ? '' : c; started = true; continue; }
    if (rejectShellEffects && ((!quote && /[;&|<>]/.test(c)) ||
      (quote !== "'" && /[$`]/.test(c)) || (dialect === 'windows' && c === '%'))) return;
    if (!quote && /\s/.test(c)) { if (started) { words.push(word); word = ''; started = false; } }
    else { word += c; started = true; }
  }
  if (quote) return;
  if (started) words.push(word);
  return words;
}
export async function normalizeCompileContext(invocation: CompileInvocation, fs: BuildFileSystem,
    identityArgs: string[] = invocation.argv): Promise<CompileUnitContext> {
  const binary = invocation.argv[0]?.split(/[\\/]/).pop()?.replace(/\.exe$/i, '') ?? '';
  const compiler: CompileUnitContext['compiler'] = /(?:^|-)gcc$/.test(binary) ? 'gcc' : binary === 'dcc' ? 'diab' : 'unknown';
  const unit: CompileUnitContext = { ...invocation, id: '', fingerprint: '', compiler, status: 'resolved', membership: 'included', builtins: 'unknown', macroActions: [], includeSearch: [], forcedInputs: [], dependencies: [], issues: [] };
  const issue = (code: string, message: string) => { unit.status = 'partial'; unit.issues.push({ code, message }); };
  let responseOperations=0,responseCharacters=0;
  async function response(args: string[], seen = new Set<string>(), depth = 0): Promise<string[]> {
    const out: string[] = [];
    for (const arg of args) {
      if(++responseOperations>4096){issue('response-limit','Response argument limit: 4096');break;}
      if (!arg.startsWith('@')) {
        responseCharacters+=arg.length;
        if(responseCharacters>65_536){issue('response-limit','Expanded command exceeds 64 KiB');break;}
        out.push(arg); continue;
      }
      const uri = resolveBuildUri(invocation.cwdUri, arg.slice(1));
      if (compiler !== 'gcc' || depth >= 8 || seen.has(uri)) { issue('unsupported-response', `Cannot resolve response file: ${uri}`); continue; }
      const text = await fs.readText(uri);
      if (text === undefined || text.length > 1_048_576) { issue('missing-response', `Response file unavailable: ${uri}`); continue; }
      unit.dependencies.push({ uri, digest: fingerprintBuildInput(text) });
      const words = splitBuildWords(text);
      if (!words) { issue('invalid-response', `Unclosed response quoting: ${uri}`); continue; }
      out.push(...await response(words, new Set([...seen, uri]), depth + 1));
    }
    return out;
  }
  const args = await response(invocation.argv.slice(1));
  const specs = new Set<string>();
  if (compiler === 'unknown') issue('unsupported-compiler-options', `Compiler options have not been verified for ${binary || 'this command'}`);
  for (let n = 0; n < args.length && compiler !== 'unknown'; n++) {
    const arg = args[n];
    const value = (prefix: string) => arg === prefix ? args[++n] : arg.slice(prefix.length);
    if (/^-([DU])/.test(arg)) {
      const body = value(arg.slice(0, 2));
      if (!body || !/^[A-Za-z_]\w*(?:\([^)]*\))?(?:=|$)/.test(body)) { issue('invalid-macro-option', `Invalid macro option: ${arg}`); continue; }
      const equal = body.indexOf('='), name = equal < 0 ? body : body.slice(0, equal);
      unit.macroActions.push(arg[1] === 'U' ? { kind: 'undef', name } : { kind: 'define', name, replacement: equal < 0 ? '1' : body.slice(equal + 1) });
    } else {
      const include = (compiler==='gcc'?['-iquote', '-isystem', '-idirafter', '-I']:['-I']).find(prefix => arg.startsWith(prefix));
      const forced = compiler==='gcc'?['-imacros', '-include'].find(prefix => arg.startsWith(prefix)):undefined;
      if (include || forced) {
        const raw = value((include ?? forced)!);
        if (!raw) { issue('missing-option-value', `Missing option value: ${arg}`); continue; }
        if(raw==='-'||raw==='@'||raw.startsWith('=')||raw.startsWith('$SYSROOT')){issue('unsupported-option',`Include search semantics not resolved: ${arg} ${raw}`);continue;}
        const uri = resolveBuildUri(invocation.cwdUri, raw.replace(/([^/:])\/{2,}/g,'$1/'));
        if (include) unit.includeSearch.push({ kind: include === '-iquote' ? 'quote' : include === '-isystem' ? 'system' : include === '-idirafter' ? 'after' : 'user', uri });
        else unit.forcedInputs.push({ kind: forced === '-imacros' ? 'macros' : 'header', uri });
      } else if (arg === '-o') { const output = args[++n]; if (output) unit.outputUri = resolveBuildUri(invocation.cwdUri, output); else issue('missing-option-value', 'Missing output path'); }
      else if (/^-M[FQT]/.test(arg)) {if(arg.length===3&&!args[++n])issue('missing-option-value',`Missing dependency output: ${arg}`);}
      else if (arg === '-x') {
        const language = args[++n];
        if (!language) issue('missing-option-value', 'Missing language');
        else if (compiler === 'gcc' && language !== 'c' && language !== 'none') issue('unsupported-option', `Unsupported input language: ${language}`);
      } else if (compiler === 'gcc' && /^--?specs=(?:nano|nosys)\.specs$/.test(arg)) {
        specs.add(arg.slice(arg.indexOf('=') + 1));
        issue('gcc-driver-specs', `GCC driver defaults and system search paths are unverified for ${arg}`);
      } else if (arg.startsWith('-') && !recognizedCompileOption(compiler, arg))
        issue(compiler==='diab'?'unsupported-compiler-options':'unsupported-option', `Option semantics not resolved: ${arg}`);
    }
  }
  // GCC can load a bare specs filename from the invocation directory. A local
  // file can replace even explicit -D/-I options, regardless of its name.
  for (const name of specs) {
    const uri = resolveBuildUri(invocation.cwdUri, name);
    let present: boolean | undefined;
    try { present = fs.exists ? await fs.exists(uri) : await fs.readText(uri) !== undefined; }
    catch (error) {
      if (['ENOENT', 'FileNotFound'].includes((error as { code?: string })?.code ?? '')) present = false;
    }
    unit.dependencies.push({ uri, digest: fingerprintBuildInput(present ?? null) });
    if (present !== false) issue('unsupported-option', present
      ? `Local GCC specs may override explicit options: ${uri}`
      : `Cannot rule out local GCC specs: ${uri}`);
  }
  if (specs.has('nano.specs') && unit.includeSearch.some(directory => directory.kind === 'system'))
    issue('unsupported-option', 'nano.specs may add a system directory before explicit -isystem paths.');
  unit.id = fingerprintBuildInput([invocation.profileId, invocation.sourceUri, unit.outputUri, invocation.cwdUri, identityArgs]);
  unit.fingerprint = fingerprintBuildInput({ ...unit, argv:identityArgs, id: undefined, fingerprint: undefined, evidence: undefined });
  return unit;
}
