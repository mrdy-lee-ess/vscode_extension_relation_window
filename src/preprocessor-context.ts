import { compilerChoices } from './compiler-lines';
import { CompileUnitContext, BuildFileSystem, BuildIssue, buildDirectory, fingerprintBuildInput, resolveBuildUri } from './build-context';
import { AnalysisWorkBudget } from './analysis-budget';
import { MacroBranch, MacroDefinition, PreprocessorEvent } from './model';
import { locationIn, tokenizeC } from './c-tokens';
export interface PreparedOccurrence {
  tables?: import('./compiler-lines').CompilerTables;
  macrosOnly?: boolean;
  key: string; uri: string; text: string; entryEnvironmentFingerprint: string; maskedText: string;
  inactive: { start: number; end: number }[];
  timeline: { offset: number; value: PreprocessorEvent; inherited?: boolean }[];
  resolvedIncludes: { start: number; uri: string; key?: string }[];
}
export interface PreparedContext {
  occurrences: PreparedOccurrence[]; dependencies: { uri: string; digest: string }[];
  missingCandidates: string[]; issues: BuildIssue[]; fingerprint: string;
}
type DirectiveRewrite = { start: number; end: number; value: string };
export function maskInactive(text: string, ranges: readonly { start: number; end: number }[], replacements: readonly DirectiveRewrite[] = []) {
  if (!ranges.length && !replacements.length) return text;
  const chars = text.split('');
  for (const { start, end } of ranges) for (let n = start; n < end; n++) if (chars[n] !== '\n' && chars[n] !== '\r') chars[n] = ' ';
  for (const { start, end, value } of replacements) {
    let written = 0;
    for (let n = start; n < end; n++) if (chars[n] !== '\n' && chars[n] !== '\r') chars[n] = value[written++] ?? ' ';
  }
  return chars.join('');
}
type Truth = boolean | undefined;
type Environment = Map<string, MacroDefinition | null | undefined>;
// Recognize only a single outer #ifndef with no alternative or trailing
// declarations. Multi-inclusion headers (e.g. section maps) must run again.
function wholeHeaderGuard(tokens: ReturnType<typeof tokenizeC>) {
  if (tokens[0]?.text !== '#' || tokens[1]?.text !== 'ifndef' || tokens[3]?.text !== '#' ||
      tokens[4]?.text !== 'define' || tokens[5]?.text !== tokens[2].text ||
      tokens.at(-2)?.text !== '#' || tokens.at(-1)?.text !== 'endif') return;
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].text !== '#' || i && tokens[i - 1].location.line === tokens[i].location.line) continue;
    const directive = tokens[i + 1]?.text;
    if (directive === 'if' || directive === 'ifdef' || directive === 'ifndef') depth++;
    if (depth === 1 && (directive === 'else' || directive?.startsWith('elif'))) return;
    if (directive === 'undef' && tokens[i + 2]?.text === tokens[2].text) return;
    if (directive === 'endif' && --depth === 0 && i !== tokens.length - 2) return;
  }
  return depth === 0 ? tokens[2].text : undefined;
}
const both = (a: Truth, b: Truth): Truth => a === false || b === false ? false : a === true && b === true ? true : undefined;
const inverse = (a: Truth): Truth => a === undefined ? undefined : !a;

// A deliberately small C integer subset. Unknown ABI width/signedness never uses JS bitwise coercion.
type ConditionMacros = ReadonlyMap<string, Pick<MacroDefinition, 'body' | 'parameters'> | null | undefined>;
export function integerCondition(expression: string, env: ConditionMacros, closed: boolean,
    seen = new Set<string>(), budget = { remaining: 256, negative: false, unsigned: false }): bigint | undefined {
  if (seen.size > 32 || --budget.remaining < 0) return;
  const tokens = tokenizeC(expression, locationIn(expression, '')).map(t => t.text); let at = 0;
  const priorities: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4 };
  const known = (name: string): Truth => env.has(name) ? env.get(name) === undefined ? undefined : env.get(name) !== null : closed ? false : undefined;
  function atom(): bigint | undefined {
    const token = tokens[at++];
    if (token === '!') { const value = atom(); return value === undefined ? undefined : value === 0n ? 1n : 0n; }
    if (token === '(') { const value = parse(1); if (tokens[at++] !== ')') return; return value; }
    if (token === 'defined') {
      const parenthesis = tokens[at] === '('; if (parenthesis) at++;
      const name = tokens[at++]; if (!name || !/^[A-Za-z_]\w*$/.test(name) || parenthesis && tokens[at++] !== ')') return;
      const value = known(name); return value === undefined ? undefined : value ? 1n : 0n;
    }
    // A signed decimal literal is unambiguous within the supported range.
    // Leave mixed signed/unsigned conversions to the compiler.
    if (closed && token === '-') {
      const value = /^(0|[1-9]\d{0,9})(?:ll?)?$/i.exec(tokens[at++] ?? '')?.[1];
      if (!value || BigInt(value) > 2_147_483_647n) return;
      budget.negative = true;
      return -BigInt(value);
    }
    const literal = /^(0x[0-9a-f]+|0[0-7]*|[1-9]\d*)(?:u(?:ll?)?|ll?u?)?$/i.exec(token ?? '')?.[1];
    if (literal) {
      if (/u/i.test(token)) budget.unsigned = true;
      const value = /^0[0-7]+$/.test(literal) ? BigInt('0o' + literal.slice(1)) : BigInt(literal);
      return value <= 2_147_483_647n ? value : undefined;
    }
    if (/^[A-Za-z_]\w*$/.test(token ?? '')) {
      if (seen.has(token)) return;
      const macro = env.get(token);
      if (macro && !macro.parameters && macro.body) return integerCondition(macro.body, env, closed, new Set([...seen, token]), budget);
      return known(token) === false ? 0n : undefined;
    }
    return;
  }
  function parse(minimum: number): bigint | undefined {
    let left = atom();
    while ((priorities[tokens[at]] ?? 0) >= minimum) {
      const operator = tokens[at++], right = parse(priorities[operator] + 1);
      if (operator === '&&') left = left === 0n || right === 0n ? 0n : left !== undefined && right !== undefined ? 1n : undefined;
      else if (operator === '||') left = left !== undefined && left !== 0n || right !== undefined && right !== 0n ? 1n : left === 0n && right === 0n ? 0n : undefined;
      else if (left === undefined || right === undefined) left = undefined;
      else left = (operator === '==' ? left === right : operator === '!=' ? left !== right : operator === '<' ? left < right : operator === '>' ? left > right : operator === '<=' ? left <= right : left >= right) ? 1n : 0n;
    }
    return left;
  }
  const result = parse(1); return at === tokens.length && !(budget.negative && budget.unsigned) ? result : undefined;
}

export async function preparePreprocessorContext(unit: CompileUnitContext, fs: BuildFileSystem, text: string,
  control: { shouldCancel?: () => boolean; workBudget: AnalysisWorkBudget; eligibleHeader: (uri: string) => boolean;
    headerCharacters?: number;
    recordedHeaderLength?: (uri: string) => number | undefined;
    matchesRecordedInput?: (uri: string) => boolean;
    emitted?: number[];
    macroConditions?: [number,boolean][];
    headerDefinitions?: ReadonlySet<number>;
    headerBranches?: ReadonlyMap<number,boolean|undefined>;
    onOccurrence?: (occurrence: PreparedOccurrence) => void;
    checkMemory?: (chars: number) => void }): Promise<PreparedContext> {
  const result: PreparedContext = { occurrences: [], dependencies: [], missingCandidates: [], issues: [], fingerprint: '' };
  const environment: Environment = new Map(), texts = new Map<string, string | undefined>([[unit.sourceUri, text]]), stack = new Set<string>();
  let headerCharacters = 0;
  // Only a known build snapshot can anchor the cost of small edits. Bound
  // their total size difference per unit, preserving the 64 KiB ceiling.
  const limit = control.headerCharacters ?? 0;
  let tolerance = Math.min(Math.floor(limit / 100), 65536 - limit);
  let serial = 0, stopped = false, definitionVersion = 0, opaqueVersion = 0;
  const versions = new Map<string, number>(), identities = new Map<string, string>();
  const once = new Map<string, MacroBranch[][]>();
  const guardNames = new Map<string,string>();
  // Keep structural guard evidence separate from values made unknown by a
  // missing system header. Never infer a numeric macro value from this map.
  const guarded = new Map<string, { uri: string; path: MacroBranch[] }[]>();
  let replayLimited = false;
  const expandedUris = new Set<string>();
  const addIssue = (code: string, message: string) => { if (result.issues.length < 128) result.issues.push({ code, message }); };
  const envFingerprint = (env: Environment) => fingerprintBuildInput([...env].map(([name, macro]) => [name, macro, macro === undefined]));
  // Nested includes share one environment. Record mutations made since each
  // #if so even a tiny conditional need not clone every visible definition.
  const changes: { name: string; previous: MacroDefinition | null | undefined; present: boolean }[] = [];
  let branchDepth = 0;
  function assign(name: string, value: MacroDefinition | null | undefined) {
    const previous = environment.get(name);
    if (previous === value && (previous !== undefined || environment.has(name))) return;
    if (branchDepth) changes.push({ name, previous, present: environment.has(name) });
    environment.set(name, value);
  }
  const opaque = (env: Environment) => { opaqueVersion++; for (const name of env.keys()) assign(name, undefined); };
  const inherited = new Map<MacroDefinition | string, PreparedOccurrence['timeline'][number]>();
  const headerTokens = new Map<string, ReturnType<typeof tokenizeC>>();
  const skippedMasks = new Map<string, string>();
  let cachedTokens = 0;
  function conditionIdentity(kind: string, expression: string, env: Environment, fallback: string) {
    kind = kind.replace(/^elif/, 'if');
    const names = new Set(tokenizeC(expression, locationIn(expression, '')).filter(t => /^[A-Za-z_]\w*$/.test(t.text) && t.text !== 'defined').map(t => t.text));
    for (const name of names) {
      const macro = env.get(name);
      if (names.size > 256 || name.startsWith('__') || macro?.opaque || macro?.body.includes('##')) return fallback;
      if (macro) for (const token of tokenizeC(macro.body, () => macro.location)) if (/^[A-Za-z_]\w*$/.test(token.text) && !macro.parameters?.includes(token.text)) names.add(token.text);
    }
    const signature = fingerprintBuildInput([kind, expression, opaqueVersion, [...names].sort().map(name => [name, versions.get(name) ?? 0])]);
    const previous = identities.get(signature); if (previous) return previous;
    identities.set(signature, fallback); return fallback;
  }
  let compilerEvidenceValid = true;
  async function read(uri: string) {
    if (texts.has(uri)) return texts.get(uri);
    const value = await fs.readText(uri); texts.set(uri, value);
    result.dependencies.push({ uri, digest: fingerprintBuildInput(value ?? null) });
    if (value === undefined) result.missingCandidates.push(uri);
    // A newly added file can shadow a recorded header earlier in the
    // include search even when every original input still matches.
    else if (control.matchesRecordedInput && !control.matchesRecordedInput(uri)) compilerEvidenceValid = false;
    return value;
  }
  const origin = { ...locationIn(text, unit.sourceUri)(0, 0), context: 'command:' + unit.id };
  for (const action of unit.macroActions) {
    const fn = /^(\w+)\(([^)]*)\)$/.exec(action.name), name = fn?.[1] ?? action.name;
    environment.set(name, action.kind === 'undef' ? null : { name, body: action.replacement ?? '1', parameters: fn ? fn[2].split(',').map(v => v.trim()).filter(Boolean) : undefined, location: origin, conditions: [] });
  }
  async function visit(uri: string, source: string, env: Environment, depth: number, pathConditions: MacroBranch[] = []): Promise<PreparedOccurrence | undefined | null> {
    const knownGuard = guardNames.get(uri);
    const covered = (path: MacroBranch[]) => path.every(b => pathConditions.some(other => b.key === other.key && b.value === other.value));
    const visits = knownGuard ? guarded.get(knownGuard)?.filter(v => v.uri === uri) : undefined;
    const skipped = once.get(uri)?.some(covered) || visits?.some(v => covered(v.path));
    let headerCost = !skipped && uri !== unit.sourceUri ? source.length : 0;
    const priorSize = headerCost && tolerance > 0 ? control.recordedHeaderLength?.(uri) : undefined;
    const difference = priorSize === undefined ? 0 : Math.abs(priorSize - headerCost);
    if (priorSize !== undefined && difference <= tolerance) headerCost = priorSize;
    if (control.headerCharacters !== undefined && headerCost > control.headerCharacters - headerCharacters) {
      addIssue('automatic-header-limit','Automatic header traversal limit. Later conditions may be unresolved.');
      opaque(env);
      return null;
    }
    control.checkMemory?.(source.length);
    const entryEnvironmentFingerprint = envFingerprint(env);
    // Keep include-site identities stable across edits. The environment is
    // a revision input (including the disk context digest), not a site ID.
    const key = fingerprintBuildInput([unit.id, unit.fingerprint, uri, ++serial]);
    if (control.shouldCancel?.() || depth > 32 || serial > 40_000) {
      addIssue(control.shouldCancel?.() ? 'cancelled' : 'preprocessor-limit', `Preprocessor traversal stopped at ${uri}`); opaque(env); return;
    }
    const originalLocation = locationIn(source, uri), locate: ReturnType<typeof locationIn> = (start, end) => ({ ...originalLocation(start, end), context: key });
    // Only offsets and line numbers are read from tokens. Attach the
    // occurrence's own context when creating each directive or macro below.
    let tokens = headerTokens.get(uri);
    if (!tokens) {
      tokens = tokenizeC(source, originalLocation);
      if (depth && cachedTokens + tokens.length <= 64 * 1024) {
        headerTokens.set(uri, tokens);
        cachedTokens += tokens.length;
      }
    }
    const occurrence: PreparedOccurrence = { key, uri, text: source, entryEnvironmentFingerprint, maskedText: source, inactive: [], timeline: [], resolvedIncludes: [] };
    const recorded = uri===unit.sourceUri && control.macroConditions ? new Map(control.macroConditions) : undefined;
    const choices = uri===unit.sourceUri && control.emitted ? compilerChoices(source,tokens,control.emitted) : undefined;
    const guardName = knownGuard ?? wholeHeaderGuard(tokens);
    if (guardName) guardNames.set(uri, guardName);
    // A missing compiler header can leave many mutually exclusive paths
    // unresolved. Bound speculative replays per unit. A new header, a
    // guard reopened by #undef, or a direct multi-include stays eligible.
    const replay = pathConditions.length && (guardName ? visits?.length : expandedUris.has(uri));
    const work = !skipped && replay && control.workBudget.progressive
      ? control.workBudget.consume('replays:' + unit.id, tokens.length, 'macros')
      : control.workBudget.consumeProject(tokens.length, 'macros');
    if (work === 'project-limit') { addIssue('preprocessor-limit', 'Preprocessor work limit'); stopped = true; opaque(env); return; }
    if (work === 'function-limit') {
      if (!replayLimited) {
        replayLimited = true;
        if (result.issues.length === 128) result.issues.pop();
        addIssue('include-alternatives', 'Conditional include alternative limit. Some build-specific relationships may be missing.');
      }
      return null;
    }
    if (skipped) {
      occurrence.inactive = [{start:0,end:source.length}];
      let mask = skippedMasks.get(uri);
      if (mask === undefined) {
        mask = maskInactive(source, occurrence.inactive);
        skippedMasks.set(uri, mask);
      }
      occurrence.maskedText = mask;
      result.occurrences.push(occurrence);
      return occurrence;
    }
    if (stack.has(uri + ':' + entryEnvironmentFingerprint)) {
      addIssue('preprocessor-limit', `Preprocessor traversal stopped at ${uri}`); opaque(env); return;
    }
    // Only admitted expansions spend the allowance. A large SDK header or a
    // rejected conditional replay must leave room for later includes.
    headerCharacters += headerCost;
    if (headerCost === priorSize) tolerance -= difference;
    expandedUris.add(uri);
    let guardBranch: MacroBranch | undefined;
    const guardOpaqueVersion = opaqueVersion;
    for (const [name, macro] of env) if (macro !== undefined && !macro?.opaque) {
      let item = inherited.get(macro ?? name);
      if (!item) {
        item = { offset: -1, inherited: true, value: macro
          ? { kind: 'define', location: macro.location, conditions: [], macro: { ...macro, conditions: [], branches: [] } }
          : { kind: 'undef', location: origin, conditions: [], name } };
        inherited.set(macro ?? name, item);
      }
      occurrence.timeline.push(item);
    }
    const conditional: { parent: Truth; remaining: Truth; branch: Truth; start: number; outcomes: Environment[]; skippedName?: string; skippedDefined?: boolean; choices: MacroBranch[]; remainingChoices: MacroBranch[] }[] = [];
    const replacements: DirectiveRewrite[] = [];
    let signature: { open: DirectiveRewrite; other?: DirectiveRewrite; body?: boolean } | undefined;
    let active: Truth = true, cursor = 0;
    // Consecutive directives in one arm share an immutable branch path.
    let arm: { branches: MacroBranch[]; conditions: string[] } | undefined;
    const currentArm = () => {
      if (!arm) {
        const branches = conditional.flatMap(c => c.choices);
        arm = { branches, conditions: branches.map(b => b.condition) };
      }
      return arm;
    };
    const defineEvent = (event: PreprocessorEvent, offset: number) => occurrence.timeline.push({ offset, value: event });
    const finishArm = (state: typeof conditional[number]) => {
      if (state.branch !== false) {
        const changed: Environment = new Map();
        for (let i = state.start; i < changes.length; i++) {
          const { name } = changes[i];
          changed.set(name, env.get(name));
        }
        state.outcomes.push(changed);
      }
      while (changes.length > state.start) {
        const { name, previous, present } = changes.pop()!;
        if (present) env.set(name, previous);
        else env.delete(name);
      }
    };
    const merge = (outcomes: Environment[]) => {
      if (outcomes.length === 1) {
        for (const [name, value] of outcomes[0]) assign(name, value);
        return;
      }
      const names = new Set(outcomes.flatMap(value => [...value.keys()]));
      for (const name of names) {
        // An omitted entry keeps the original value. Explicit undef (null)
        // and an uncertain value (undefined) must not inherit it.
        const read = (outcome: Environment) => outcome.has(name) ? outcome.get(name) : env.get(name);
        const first = read(outcomes[0]);
        const same = outcomes.every(outcome => {
          const other = read(outcome);
          return first === other || (first && other && fingerprintBuildInput(first) === fingerprintBuildInput(other));
        });
        if (same) assign(name, first);
        else if (first && outcomes.every(outcome => !!read(outcome))) {
          // All feasible paths define the name. Only an identical object-like
          // replacement is usable as a value. No single definition site wins.
          const common = !first.parameters && outcomes.every(outcome => {
            const other = read(outcome)!;
            return !other.parameters && other.body === first.body;
          });
          assign(name, {name, opaque:true, body:common ? first.body : '', location:origin, conditions:[]});
        } else assign(name, undefined);
      }
    };
    stack.add(uri + ':' + entryEnvironmentFingerprint);
    for (let n = 0; n < tokens.length; n++) {
      if((n&255)===0&&control.shouldCancel?.()){addIssue('cancelled','Preprocessor analysis cancelled');stopped=true;opaque(env);break;}
      const token = tokens[n];
      if (token.text !== '#' || n && tokens[n - 1].location.line === token.location.line) continue;
      let end = source.indexOf('\n', token.location.start);
      while (end >= 0 && /\\\r?$/.test(source.slice(token.location.start, end))) end = source.indexOf('\n', end + 1);
      if (end < 0) end = source.length; else end++;
      if (active === false && cursor < token.location.start) occurrence.inactive.push({ start: cursor, end: token.location.start });
      cursor = end;
      let last = n + 1; while (last < tokens.length && tokens[last].location.start < end) last++;
      const directive = tokens[n + 1]?.text, tail = tokens.slice(n + 2, last), expression = tail.map(t => t.text).join(' '), location = locate(token.location.start, end);
      const raw = source.slice(token.location.start, end).replace(/\\\r?\n/g, ' ').trim();
      // A resolved guard can split a return type from the function declarator.
      // Remove just its delimiters if the selected arm opens a shared body.
      const previous = tokens[n - 1];
      if (signature) {
        if (active && previous?.text === '{' && tokens[n - 2]?.text === ')') signature.body = true;
        if (directive === 'else' && !signature.other) signature.other = { start: location.start, end, value: '' };
        else {
          if (directive === 'endif' && signature.body) {
            signature.open.value = '';
            if (signature.other) replacements.push(signature.other);
            replacements.push({ start: location.start, end, value: '' });
          }
          signature = undefined;
        }
      }
      n = last - 1;
      const test = (kind: string): Truth => {
        if(control.headerBranches?.has(location.line+1))return control.headerBranches.get(location.line+1);
        const observed = compilerEvidenceValid ? choices?.get(location.start) ?? recorded?.get(location.line+1) : undefined;
        if (observed !== undefined) return observed;
        if (kind === 'ifdef' || kind === 'ifndef' || kind === 'elifdef' || kind === 'elifndef') {
          const name = tail[0]?.text, known = env.has(name) ? env.get(name) === undefined ? undefined : env.get(name) !== null : unit.builtins === 'known' ? false : undefined;
          return kind.endsWith('ndef') ? inverse(known) : known;
        }
        const number = integerCondition(expression, env, unit.builtins === 'known'); return number === undefined ? undefined : number !== 0n;
      };
      if (['if', 'ifdef', 'ifndef'].includes(directive)) {
        arm = undefined;
        const value = test(directive), label = raw, branchKey = conditionIdentity(directive, expression, env, key + ':' + location.start);
        branchDepth++;
        // If a simple #ifndef falls through, its operand was already
        // defined. The implicit alternative of #ifdef proves the converse.
        const skippedName = active === true && value === undefined && (directive === 'ifdef' || directive === 'ifndef') && tail.length === 1
          ? tail[0].text : undefined;
        conditional.push({ skippedName, skippedDefined:directive==='ifndef', parent: active, remaining: inverse(value), branch: both(active, value), start: changes.length, outcomes: [],
          choices: value === undefined ? [{ key: branchKey, value: true, condition: label }] : [], remainingChoices: value === undefined ? [{key:branchKey,value:false,condition:`else of ${label}`}] : [] });
        if (guardName && token === tokens[0]) guardBranch = conditional[0].choices[0];
        active = both(active, value);
        if (value !== undefined) {
          const open = { start: location.start, end, value: `#if ${value ? 1 : 0}` };
          replacements.push(open);
          if (previous && !previous.directive && /^[A-Za-z_*]/.test(previous.text)) signature = { open };
        }
      } else if (['elif', 'elifdef', 'elifndef', 'else'].includes(directive)) {
        arm = undefined;
        const state = conditional.at(-1); if (!state) { addIssue('invalid-condition', `Unexpected #${directive} in ${uri}`); continue; }
        finishArm(state);
        const value = directive === 'else' ? true : test(directive), branch = both(state.remaining, value);
        const branchKey = conditionIdentity(directive, expression, env, key + ':' + location.start);
        state.choices = [...state.remainingChoices, ...(value === undefined ? [{key:branchKey,value:true,condition:raw}] : [])];
        if(value === undefined)state.remainingChoices.push({key:branchKey,value:false,condition:`else of ${raw}`});
        state.branch = both(state.parent, branch); state.remaining = both(state.remaining, inverse(value)); active = state.branch;
        if (directive !== 'else' && value !== undefined) replacements.push({ start: location.start, end, value: `#elif ${value ? 1 : 0}` });
      } else if (directive === 'endif') {
        arm = undefined;
        const state = conditional.pop(); if (!state) { addIssue('invalid-condition', `Unexpected #endif in ${uri}`); continue; }
        // Keep uncertainty for ordinary preprocessing. Signature recovery can
        // recognize the positive branch of a whole-header include guard.
        if (guardBranch && state.choices[0] === guardBranch && last === tokens.length) guardBranch.includeGuard = true;
        finishArm(state);
        branchDepth--;
        if (state.remaining !== false || state.parent === false) {
          const skipped: Environment = new Map();
          const name = state.skippedName;
          if (name) skipped.set(name, state.skippedDefined ? {name,opaque:true,body:'',location:origin,conditions:[]} : null);
          state.outcomes.push(skipped);
        }
        merge(state.outcomes); active = state.parent;
      } else if (active === false || directive==='define' && control.headerDefinitions && !control.headerDefinitions.has(location.line+1)) occurrence.inactive.push({ start: location.start, end });
      else if (directive === 'define') {
        const definition = /^#\s*define\s+([A-Za-z_]\w*)(\([^)]*\))?\s*([\s\S]*)$/.exec(raw);
        if (!definition) { addIssue('invalid-define', `Unresolved macro definition in ${uri}`); opaque(env); continue; }
        const { branches, conditions } = currentArm(), macro: MacroDefinition = { name: definition[1], body: definition[3],
          parameters: definition[2] ? definition[2].slice(1, -1).split(',').map(v => v.trim()).filter(Boolean) : undefined,
          location: locate(tail[0].location.start, tail[0].location.end), conditions, branches };
        if(macro.parameters?.at(-1)?.endsWith('...'))macro.variadic=macro.parameters.pop()!.slice(0,-3).trim()||'__VA_ARGS__';
        versions.set(macro.name,++definitionVersion);
        if (macro.name === guardName && token === tokens[3]) {
          const paths = guarded.get(guardName) ?? [];
          paths.push({ uri, path: pathConditions });
          guarded.set(guardName, paths);
        }
        assign(macro.name, macro); defineEvent({ kind: 'define', macro, location, conditions, branches }, location.start);
      } else if (directive === 'undef') {
        const name = tail[0]?.text; if (name) { guarded.delete(name); assign(name, null); versions.set(name,++definitionVersion); const { branches, conditions } = currentArm(); defineEvent({ kind: 'undef', name, location, conditions, branches }, location.start); }
      } else if (directive === 'include') {
        const rawName = tail.length ? source.slice(tail[0].location.start,tail.at(-1)!.location.end).replace(/\\\r?\n/g,'').trim() : '', macro = env.get(rawName);
        const expanded = macro && !macro.parameters ? macro.body : rawName;
        const path = /^"([^"\n]+)"$/.exec(expanded) ?? /^<([^>\n]+)>$/.exec(expanded);
        const { branches, conditions } = currentArm(), system = expanded.startsWith('<');
        let included: PreparedOccurrence | undefined | null;
        if (path) {
          const ordered = [...(!system ? [{ kind: 'quote', uri: buildDirectory(uri) }] : []), ...unit.includeSearch.filter(i => !system || i.kind !== 'quote')]
            .sort((a, b) => ['quote', 'user', 'system', 'after'].indexOf(a.kind) - ['quote', 'user', 'system', 'after'].indexOf(b.kind));
          for (const directory of ordered) {
            if(directory.kind==='after'&&unit.builtins!=='known'){addIssue('unknown-default-includes','Compiler default include directories precede -idirafter and are unknown');break;}
            const candidate = resolveBuildUri(directory.uri, path[1]);
            // A blocked earlier search candidate cannot silently be bypassed.
            if (!control.eligibleHeader(candidate)) { addIssue('header-out-of-scope', `Required header search is outside Include/Exclude: ${candidate}`); break; }
            const header = await read(candidate); if (header === undefined) continue;
            included = await visit(candidate, header, env, depth + 1,
              [...pathConditions, ...branches]);
            if (included) {
              occurrence.resolvedIncludes.push({ start: location.start, uri: candidate, key: included.key });
              let joined: { child: PreprocessorEvent; conditions: string[]; branches: MacroBranch[] } | undefined;
              for (const { value, inherited } of included.timeline) {
                if (inherited) continue;
                if (!branches.length) { defineEvent(value, location.start); continue; }
                if (!joined || joined.child.branches !== value.branches || joined.child.conditions !== value.conditions) {
                  joined = { child: value, conditions: [...conditions, ...value.conditions], branches: [...branches, ...(value.branches ?? [])] };
                }
                defineEvent({ ...value, conditions: joined.conditions, branches: joined.branches }, location.start);
              }
              control.onOccurrence?.(included);
            }
            break;
          }
        }
        if (!included) {
          opaque(env);
          if (included !== null) addIssue('unresolved-include', `Header not resolved at ${uri}:${location.line + 1}: ${expression}`);
          defineEvent({ kind: 'include', path: path?.[1] ?? expression, system, location, conditions, branches }, location.start);
        }
      } else if (!['pragma', 'error', 'warning', 'line'].includes(directive)) {
        opaque(env); addIssue('unsupported-directive', `Unsupported #${directive} in ${uri}`);
      } else if (directive === 'pragma' && /push_macro|pop_macro/.test(expression)) { guarded.clear(); opaque(env); addIssue('unsupported-directive', `Unsupported pragma in ${uri}`); }
      else if (directive === 'pragma' && expression === 'once' && active === true) {
        const paths = once.get(uri) ?? [];
        paths.push(pathConditions);
        once.set(uri, paths);
      }
    }
    if (active === false && cursor < source.length) occurrence.inactive.push({ start: cursor, end: source.length });
    if (conditional.length) {
      branchDepth -= conditional.length;
      addIssue('invalid-condition', `Unclosed preprocessor conditional in ${uri}`); opaque(env);
    }
    if (guardName && guarded.has(guardName) && opaqueVersion === guardOpaqueVersion && env.get(guardName) === undefined)
      assign(guardName,{name:guardName,body:'',opaque:true,location:origin,conditions:[]});
    occurrence.maskedText = maskInactive(source, occurrence.inactive, replacements);
    result.occurrences.push(occurrence);
    stack.delete(uri + ':' + entryEnvironmentFingerprint); return occurrence;
  }
  const forcedEvents: PreparedOccurrence['timeline'] = [];
  const forcedHeaders: PreparedOccurrence['resolvedIncludes'] = [];
  for (const input of [...unit.forcedInputs.filter(i => i.kind === 'macros'), ...unit.forcedInputs.filter(i => i.kind === 'header')]) {
    if (!control.eligibleHeader(input.uri)) { opaque(environment); addIssue('header-out-of-scope', `Required forced input outside Include/Exclude: ${input.uri}`); continue; }
    const header = await read(input.uri);
    if (header === undefined) { opaque(environment); addIssue('unresolved-include', `Missing forced input: ${input.uri}`); continue; }
    const begin=result.occurrences.length,occurrence = await visit(input.uri, header, environment, 0);
    if (occurrence) {
      forcedEvents.push(...occurrence.timeline.filter(e => !e.inherited).map(e => ({ ...e, offset: -1 })));
      if(input.kind==='macros')for(const file of result.occurrences.slice(begin))file.macrosOnly=true;
      else {
        forcedHeaders.push({start:-1,uri:input.uri,key:occurrence.key});
        control.onOccurrence?.(occurrence);
      }
    }
  }
  const main = await visit(unit.sourceUri, text, environment, 0);
  if (main) {
    main.timeline.unshift(...forcedEvents);
    main.resolvedIncludes.unshift(...forcedHeaders);
    control.onOccurrence?.(main);
  }
  if (stopped) result.occurrences = [];
  result.fingerprint = fingerprintBuildInput([unit.fingerprint, result.dependencies, result.missingCandidates, result.issues]);
  return result;
}
