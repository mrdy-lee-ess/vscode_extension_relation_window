import { posix, win32 } from 'node:path';
import { BuildEntry, BuildEvidence, BuildFileSystem, BuildProfile, buildDirectory, canonicalBuildUri, fingerprintBuildInput, normalizeCompileContext, resolveBuildUri, splitBuildWords } from './build-context';

import { expandMake, makePattern, MakeVariable } from './build-make-expression';
import { MAKE_EXTRACTION_VERSION, MakeStatement, parseMakefile } from './build-make-parser';
import { compileArguments, readMakeOutput } from './build-output';
import { readCompilationDatabase } from './build-compilation-database';
type Variable = MakeVariable;
interface Rule { targets: string[]; prerequisites: string[]; recipes: { text: string; evidence: BuildEvidence }[] }
const unknown = '\u0000';
const makeDefaults = { MAKE: 'make', CC: 'cc', CXX: 'g++', AR: 'ar', AS: 'as', LD: 'ld', CPP: '$(CC) -E' };
function makePath(uri: string) {
  const url = new URL(uri);
  const host = url.protocol === 'file:' && url.host ? '//' + url.host : '';
  return host + decodeURIComponent(url.pathname).replace(/^\/([a-z]:)(?:\/|$)/i, '$1/').replace(/\/+/g, '/');
}
function makeAbsolute(cwd: string, path: string) {
  const base = makePath(cwd);
  if (!/^(?:[a-z]:\/|\/\/)/i.test(base)) return posix.resolve(base, path);
  // D:foo depends on the process's per-drive working directory.
  if (/^[a-z]:(?![\\/])/i.test(path)) return;
  return win32.resolve(base, path).replace(/\\/g, '/');
}
function logicalLines(text: string, continuation = '\\') {
  const physical=text.split(/\r?\n/), result:{text:string;line:number}[]=[];
  for(let line=0;line<physical.length;line++) {
    const start=line;let text=physical[line];
    while(text.endsWith(continuation)&&line+1<physical.length)text=text.slice(0,-1)+' '+physical[++line];
    result.push({text,line:start});
  }
  return result;
}
export async function extractStaticBuildOptions(fs: BuildFileSystem, entry: BuildEntry, sourceUris: readonly string[], environment: Record<string, string | undefined>): Promise<BuildProfile> {
  if (entry.dialect === 'make-output') return readMakeOutput(fs, entry, sourceUris);
  if (entry.dialect === 'compilation-database') return readCompilationDatabase(fs, entry);
  const profile: BuildProfile = { id: entry.id, entry, fingerprint: '', units: [], coverage: 'partial', dependencies: [], relevantEnvironment: [], issues: [] };
  const readCache = new Map<string, string | undefined>(), dependencies = new Map<string, string>(), usedEnvironment = new Set<string>();
  const knownSources = new Set(sourceUris.map(uri=>canonicalBuildUri(uri))), prerequisiteDirectories = new Map<string, Set<string>>();
  let operations = 0, failed = false, bytesRead = 0;
  const overlay = new Map<string, string | undefined>();
  const metadataKey=(uri:string)=>canonicalBuildUri(uri,entry.dialect==='cmd'||process.platform==='win32');
  const issue = (code: string, message: string, evidence?: BuildEvidence) => {
    failed = true;
    if (profile.issues.length < 128) profile.issues.push({ code, message, evidence });
    else if(code==='extraction-limited'&&!profile.issues.some(issue=>issue.code===code))profile.issues[127]={code,message,evidence};
  };
  async function read(uri: string, evidence?: BuildEvidence, optional = false) {
    if (overlay.has(metadataKey(uri))) { const text=overlay.get(metadataKey(uri)); if(text===undefined&&!optional)issue('missing-build-input',`Build input unavailable: ${uri}`,evidence); return text; }
    if (readCache.has(uri)) {
      const text=readCache.get(uri);
      if(text===undefined&&!optional)issue('missing-build-input',`Build input unavailable: ${uri}`,evidence);
      return text;
    }
    if (++operations > 20_000) { issue('extraction-limited', 'Build extraction operation limit', evidence); return; }
    let text: string | undefined;
    try { text = await fs.readText(uri); } catch { /* Report the unavailable dependency below. */ }
    if (text !== undefined && text.length > 1_048_576) { issue('file-limited', `Build input exceeds 1 MiB: ${uri}`, evidence); text = undefined; }
    if(text!==undefined&&(bytesRead+=Buffer.byteLength(text))>16*1024*1024){issue('extraction-limited','Build input exceeds the 16 MiB extraction budget',evidence);text=undefined;}
    readCache.set(uri, text); dependencies.set(uri, fingerprintBuildInput(text ?? null));
    if (text === undefined && !optional) issue('missing-build-input', `Build input unavailable: ${uri}`, evidence);
    return text;
  }
  function expand(text: string, variables: Map<string, Variable>, evidence: BuildEvidence, automatic: Record<string, string> = {}, cwd=entry.cwdUri, evaluate?: (text:string)=>Promise<void>): Promise<string> {
    return expandMake(text,variables,automatic,{step:()=>++operations<=20_000,issue:message=>issue(/limit|exceeds/.test(message)?'extraction-limited':'unsupported-expression',message,evidence),read:path=>read(resolveBuildUri(cwd,path),evidence),environment:name=>usedEnvironment.add(name),evaluate,
      absolute:path=>makeAbsolute(cwd,path),
      wildcard:async pattern=>{
        const slash=pattern.lastIndexOf('/'),directory=pattern.slice(0,slash+1),name=pattern.slice(slash+1);
        if(/[*?[\]]/.test(directory)||/[\[\]]/.test(name)||++operations>20_000)return;
        const uri=resolveBuildUri(cwd,directory||'.');let entries:Awaited<ReturnType<BuildFileSystem['list']>>;
        try{entries=await fs.list(uri);}catch{return;}
        dependencies.set(uri,fingerprintBuildInput(entries.map(entry=>[entry.uri,entry.kind]).sort()));
        const expression=new RegExp('^'+name.split(/([*?])/).map(part=>part==='*'?'.*':part==='?'?'.':part.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('')+'$');
        const found:string[]=[];
        for(const entry of entries){if(++operations>20_000){issue('extraction-limited','Make wildcard traversal limit',evidence);return;}
          const leaf=decodeURIComponent(entry.uri.split('/').pop()!);if(expression.test(leaf))found.push(directory+leaf);}
        return found.sort().join(' ');
      }});
  }
  function words(text: string, dialect: 'posix' | 'windows', evidence: BuildEvidence): string[] {
    const result = splitBuildWords(text, dialect);
    if (!result) issue('invalid-quoting', 'Unclosed build command quoting', evidence);
    return result ?? [];
  }
  const envVariables = (env: Record<string, string | undefined>): Map<string, Variable> => new Map(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined).map(([key, value]) => [key, { value, simple: true, origin: 'environment' as const }]));
  const makeControls = new Set(['MAKEFLAGS','MFLAGS','MAKEOVERRIDES','MAKEFILES']);
  async function make(args: string[], cwd: string, env: Record<string, string | undefined>, chain: BuildEvidence[], depth: number) {
    if (depth > 32) { issue('extraction-limited', 'Recursive Make depth limit', chain.at(-1)); return; }
    const variables = envVariables(env), filenames: string[] = [], selected: string[] = [];
    for (const [name, value] of Object.entries(makeDefaults))
      if (!variables.has(name)) variables.set(name, { value, simple: false, origin: 'default' });
    for (let n = 0; n < args.length; n++) {
      const arg = args[n];
      if (arg === '-C' || arg === '--directory') { const value = args[++n]; if (value) cwd = resolveBuildUri(cwd, value); else issue('missing-option-value', 'Make directory missing', chain.at(-1)); }
      else if (arg.startsWith('-C') && arg.length > 2) cwd = resolveBuildUri(cwd, arg.slice(2));
      else if (arg === '-f' || arg === '--file') { const value = args[++n]; if (value) filenames.push(value); else issue('missing-option-value', 'Make file missing', chain.at(-1)); }
      else if (arg.startsWith('-f') && arg.length > 2) filenames.push(arg.slice(2));
      else if (/^[A-Za-z_]\w*=/.test(arg)) { const at = arg.indexOf('='); variables.set(arg.slice(0, at), { value: arg.slice(at + 1), simple: false, origin: 'command' }); }
      else if (arg.startsWith('-')) { if (!/^(?:-j\d*|-s|--silent|--no-print-directory)$/.test(arg)) issue('unsupported-make-option', `Unresolved Make option ${arg}`, chain.at(-1)); }
      else selected.push(arg);
    }
    if (selected.length && !variables.has('MAKECMDGOALS'))
      variables.set('MAKECMDGOALS', { value: selected.join(' '), simple: true, origin: 'default' });
    if (variables.get('CURDIR')?.origin !== 'command')
      variables.set('CURDIR', { value: makePath(cwd), simple: true, origin: 'file' });
    for(const name of makeControls)if(variables.get(name)?.value.trim()) {
      if(variables.get(name)?.origin==='environment')usedEnvironment.add(name);
      issue('unsupported-make-environment',`Make control variable is not interpreted: ${name}`,chain.at(-1));
    }
    if (!filenames.length) {
      for (const name of ['GNUmakefile', 'makefile', 'Makefile']) {
        const uri = resolveBuildUri(cwd, name), text = await read(uri,chain.at(-1),true);
        if (text !== undefined) { filenames.push(name); break; }
      }
      if (!filenames.length) { issue('missing-build-input', `No Makefile at ${cwd}`, chain.at(-1)); return; }
    }
    const rules: Rule[] = [], reading = new Set<string>(); let defaultTarget: string | undefined;
    type TargetVariable = {targets:string[];name:string;operator:string;raw:string;evidence:BuildEvidence};
    const exactVariables=new Map<string,TargetVariable[]>(),patternVariables:TargetVariable[]=[];
    const matchingVariables=(name:string)=>[...(exactVariables.get(name)??[]),...patternVariables.filter(item=>item.targets.some(t=>t.includes('%')&&makePattern(t,name)!==undefined))].filter(()=>++operations<=20_000).sort((a,b)=>{
      const priority=(item:typeof a)=>item.targets.includes(name)?65_537:Math.max(...item.targets.filter(t=>makePattern(t,name)!==undefined).map(t=>t.length));
      return priority(a)-priority(b);
    });
    async function assign(vs:Map<string,Variable>,name:string,operator:string,raw:string,evidence:BuildEvidence,exported=false,literal=false){
      const old=vs.get(name);if(old?.origin==='command'||operator==='?='&&old)return;
      if (literal && operator === '+=' && old?.simple && raw.includes('$')) {
        // Preserve the partial command for diagnostics without forwarding raw
        // Make syntax as if it were a shell substitution.
        issue('unsupported-expression', 'Target-specific append expansion is not resolved', evidence);
        return;
      }
      const simple=(operator===':='||operator==='::=')||operator==='+='&&old?.simple===true;
      const next=simple&&!literal?await expand(raw,vs,evidence,{},cwd):raw;
      if(makeControls.has(name)&&next.trim())issue('unsupported-make-environment',`Make control variable is not interpreted: ${name}`,evidence);
      vs.set(name,{value:operator==='+='&&old?old.value+' '+next:next,simple,origin:'file',exported:exported||old?.exported||old?.origin==='environment'});
    }
    async function evaluate(statements: MakeStatement[], nesting: number): Promise<void> {
      for (const statement of statements) {
        const evidence = statement.evidence;
        if (++operations > 20_000) { issue('extraction-limited', 'Build statement limit', evidence); return; }
        if (statement.kind === 'unsupported') { issue(statement.code, statement.message, evidence); continue; }
        if (statement.kind === 'condition') {
          for (const branch of statement.branches) {
            if (!branch.operator) { await evaluate(branch.body, nesting); break; }
            const left = await expand(branch.left ?? '', variables, evidence, {}, cwd);
            const right = await expand(branch.right ?? '', variables, evidence, {}, cwd);
            if ((left + right).includes(unknown)) { issue('unsupported-condition', 'Unresolved Make condition', evidence); break; }
            let matches = branch.operator === 'ifdef' || branch.operator === 'ifndef'
              ? !!variables.get(left.trim())?.value : left === right;
            if (branch.operator === 'ifndef' || branch.operator === 'ifneq') matches = !matches;
            if (matches) { await evaluate(branch.body, nesting); break; }
          }
        } else if (statement.kind === 'include') {
          for (const path of words(await expand(statement.value, variables, evidence, {}, cwd), 'posix', evidence)) {
            if (/[\u0000*?]/.test(path)) { issue('unsupported-include', `Unresolved Make include: ${path}`, evidence); continue; }
            const next = resolveBuildUri(cwd, path);
            if (statement.optional && await read(next, evidence, true) === undefined) continue;
            await parse(next, nesting + 1, path);
          }
        } else if (statement.kind === 'expression') {
          const value=await expand(statement.value,variables,evidence,{},cwd,async text=>{
            if(nesting>=32){issue('extraction-limited','Make eval nesting limit',evidence);return;}
            await evaluate(await parseMakefile(text,evidence.uri),nesting+1);
          });
          if(value.trim()&&!value.includes(unknown))issue('unsupported-statement','Standalone Make expansion is not empty',evidence);
        } else if (statement.kind === 'assignment') {
          const name=await expand(statement.name,variables,evidence,{},cwd);
          if(!/^[A-Za-z_][\w./-]*$/.test(name)){issue('unsupported-expression','Unresolved Make variable name',evidence);continue;}
          if (statement.targets !== undefined) {
            const targets = words(await expand(statement.targets, variables, evidence, {}, cwd), 'posix', evidence);
            const immediate=new Map<string,string>(),groups=new Map<string,TargetVariable>();
            for (const target of targets) {
              let raw = statement.value;
              const priorFailure = failed;
              if (statement.operator === ':=' || statement.operator === '::=') {
                const matching=matchingVariables(target),key=fingerprintBuildInput(matching.map(prior=>[prior.name,prior.operator,prior.raw]));
                if(immediate.has(key))raw=immediate.get(key)!;
                else {
                  const vs = new Map(variables);
                  for (const prior of matching) await assign(vs, prior.name, prior.operator, prior.raw, prior.evidence, false, true);
                  raw = await expand(raw, vs, evidence, {}, cwd);immediate.set(key,raw);
                }
              }
              failed = priorFailure;
              const groupKey=(target.includes('%')?'pattern:'+target:'literal')+'\u0000'+raw;
              let group=groups.get(groupKey);
              if(group)group.targets.push(target);
              else {group={ targets: [target], name, operator: statement.operator, raw, evidence };groups.set(groupKey,group);}
              if(target.includes('%')){if(!patternVariables.includes(group))patternVariables.push(group);}
              else {const items=exactVariables.get(target)??[];if(!items.includes(group))items.push(group);exactVariables.set(target,items);}
            }
          } else await assign(variables, name, statement.operator, statement.value, evidence, statement.exported);
        } else if (statement.kind === 'export') {
          for (const name of words(await expand(statement.names, variables, evidence, {}, cwd), 'posix', evidence)) {
            const old = variables.get(name);
            variables.set(name, { value: old?.value ?? '', simple: old?.simple ?? true, origin: old?.origin ?? 'file', exported: true });
          }
        } else if (statement.kind === 'rule') {
          const targets = words(await expand(statement.targets, variables, evidence, {}, cwd), 'posix', evidence);
          if (targets.some(t => /[\u0000*?]/.test(t))) { issue('unsupported-target', 'Unresolved Make target', evidence); continue; }
          const prerequisites = words(await expand(statement.prerequisites, variables, evidence, {}, cwd), 'posix', evidence);
          if (statement.orderOnly) prerequisites.push('|', ...words(await expand(statement.orderOnly, variables, evidence, {}, cwd), 'posix', evidence));
          rules.push({ targets, prerequisites, recipes: statement.recipes });
          if (!defaultTarget && !targets[0]?.startsWith('.') && !targets[0]?.includes('%')) defaultTarget = targets[0];
        }
      }
    }
    async function parse(uri: string, nesting: number, name: string) {
      if (nesting > 32 || reading.has(uri)) { issue('include-cycle', `Make include cycle/depth at ${uri}`); return; }
      const text = await read(uri);
      if (text === undefined) return;
      // An include may live outside cwd. Keep the Make spelling in MAKEFILE_LIST.
      const base = cwd.replace(/\/$/, '') + '/';
      const filename = name === entry.entryUri
        ? uri.startsWith(base) ? decodeURIComponent(uri.slice(base.length)) : makePath(uri)
        : name;
      const prior=variables.get('MAKEFILE_LIST')?.value;
      variables.set('MAKEFILE_LIST',{value:prior?prior+' '+filename:filename,simple:true,origin:'file'});
      reading.add(uri);
      try { await evaluate(await parseMakefile(text, uri), nesting); }
      finally { reading.delete(uri); }
    }
    for(const filename of filenames)await parse(resolveBuildUri(cwd,filename),0,filename);
    const explicitTargets=new Set(rules.flatMap(rule=>rule.targets.filter(name=>!name.includes('%'))));
    const patternRules=rules.flatMap(rule=>rule.recipes.length?[...new Set(rule.targets.filter(pattern=>pattern.includes('%')))].map(pattern=>({rule,pattern})):[]);
    const prerequisiteName=(value:string,stem:string,directory:string)=>value.includes('%')?directory+value.replace(/%/g,stem):value;
    async function available(name:string,explicitPrerequisites:Set<string>){
      const uri=resolveBuildUri(cwd,name);
      if(explicitTargets.has(name)||explicitPrerequisites.has(name)||knownSources.has(canonicalBuildUri(uri)))return true;
      const directory=buildDirectory(uri);
      let names=prerequisiteDirectories.get(directory);
      if(!names){
        if(++operations>20_000){issue('extraction-limited','Implicit prerequisite lookup limit');return false;}
        let entries:Awaited<ReturnType<BuildFileSystem['list']>>;
        try{entries=await fs.list(directory);}catch{issue('unsupported-pattern-rule',`Cannot inspect implicit prerequisite: ${name}`);return false;}
        dependencies.set(directory,fingerprintBuildInput(entries.map(entry=>[entry.uri,entry.kind]).sort()));
        names=new Set();prerequisiteDirectories.set(directory,names);
        for(const entry of entries){
          if(++operations>20_000){issue('extraction-limited','Implicit prerequisite traversal limit');return false;}
          names.add(canonicalBuildUri(entry.uri));
        }
      }
      return names.has(canonicalBuildUri(uri));
    }
    const visited=new Set<string>(),visiting=new Set<string>();
    async function target(name:string,level:number,inherited:Map<string,Variable>){
      if(++operations>20_000){issue('extraction-limited','Build target evaluation limit');return;}
      const priorFailure=failed,vs=new Map(inherited);
      try {
      for(const item of matchingVariables(name)){await assign(vs,item.name,item.operator,item.raw,item.evidence,false,true);if(item.raw.includes(unknown))failed=true;}
      const key=fingerprintBuildInput([name,[...vs]]);if(visited.has(key))return;
      if(level>64||visiting.has(name)){issue('target-cycle',`Target cycle/depth at ${name}`);return;}visiting.add(name);
      let selectedRules=rules.filter(rule=>rule.targets.includes(name)),stem:string|undefined,patternDirectory='';
      if(!selectedRules.some(r=>r.recipes.length)){
        const candidates=patternRules.flatMap(({rule,pattern})=>{
          const directory=pattern.includes('/')?'':name.slice(0,name.lastIndexOf('/')+1);
          const stem=makePattern(pattern,name.slice(directory.length));if(!stem)return [];
          if(++operations>20_000){issue('extraction-limited','Implicit pattern selection limit');return [];}
          return [{rule,stem,directory}];
        }).sort((a,b)=>a.directory.length+a.stem.length-b.directory.length-b.stem.length);
        let selected=candidates[0];
        if(candidates.length>1){
          const explicitPrerequisites=new Set(selectedRules.flatMap(rule=>rule.prerequisites));
          let matched=false;
          for(const candidate of candidates){
            let supported=true;
            for(const prerequisite of candidate.rule.prerequisites.filter(p=>p!=='|'))if(!await available(prerequisiteName(prerequisite,candidate.stem,candidate.directory),explicitPrerequisites)){supported=false;break;}
            if(supported){selected=candidate;matched=true;break;}
          }
          if(!matched)issue('unsupported-pattern-rule',`Implicit prerequisites cannot be verified for ${name}`);
        }
        if(selected){selectedRules=[...selectedRules,selected.rule];stem=selected.stem;patternDirectory=selected.directory;}
      }
      for(const rule of selectedRules){
        const prerequisites=rule.prerequisites.map(p=>stem===undefined?p:prerequisiteName(p,stem,patternDirectory));
        for(const prerequisite of prerequisites.filter(p=>p!=='|'))await target(prerequisite,level+1,vs);
        const normal=prerequisites.slice(0,prerequisites.includes('|')?prerequisites.indexOf('|'):undefined);
        for(const recipe of rule.recipes){
          const command=await expand(recipe.text.replace(/^[@+-]+/,''),vs,recipe.evidence,{'@':name,'<':normal[0]??'','^':normal.join(' '),'*':stem===undefined?'':patternDirectory+stem},cwd);
          if(command.includes(unknown))continue;
          // Make passes $$ through to the shell. Only inspect dynamic recipes to
          // distinguish generated artifacts from commands that supply options.
          const staticArgs = splitBuildWords(command, 'posix', true);
          const argv = staticArgs ?? words(command, 'posix', recipe.evidence);
          if (!argv.length) continue;
          const binary=argv[0].split(/[\\/]/).pop()!.replace(/\.exe$/,'');
          const submake = /^(?:g?make)$/.test(binary);
          const compiler = /(?:^|-)gcc$|^(?:cc|dcc|clang)$/.test(binary);
          if (!staticArgs && (submake || compiler)) {
            issue('unsupported-recipe', 'Shell expansion or operators in build command', recipe.evidence);
            continue;
          }
          if(submake){
            const inherited:Record<string,string>={},overrides:string[]=[];
            for(const [key,v]of vs){if(v.exported||v.origin==='environment')inherited[key]=await expand(v.value,vs,recipe.evidence,{},cwd);if(v.origin==='command')overrides.push(key+'='+await expand(v.value,vs,recipe.evidence,{},cwd));}
            await make([...overrides,...argv.slice(1)],cwd,inherited,[...chain,recipe.evidence],depth+1);continue;
          }
          if(!compiler){
            // A recipe for a generated artifact does not redefine a known compiler invocation.
            if(/\.(?:h|o|obj|elf|map|srec|bin|txt|dld)$/i.test(name)||/^(?:mkdir|sync)$/.test(binary)){
              if(profile.issues.length<128)profile.issues.push({code:'unresolved-artifact',message:`Generated artifact is not evaluated: ${name}`,evidence:recipe.evidence});
              if(/\.h$/i.test(name))(profile.unresolvedArtifacts??=[]).push(resolveBuildUri(cwd,name));
            }else issue('unsupported-recipe',`Recipe cannot be evaluated statically: ${argv[0]}`,recipe.evidence);
            continue;
          }
          const { inputs } = compileArguments(argv);
          if(!inputs.size){if(argv.includes('-c'))issue('missing-source','Compile command has no resolved source',recipe.evidence);continue;}
          let inputIndex=0;
          for(const source of inputs){
            if(inputIndex++&&(operations+=argv.length)>20_000){issue('extraction-limited','Multi-source normalization work limit',recipe.evidence);break;}
            const unit=await normalizeCompileContext({profileId:profile.id,sourceUri:resolveBuildUri(cwd,source),cwdUri:cwd,argv,dialect:'posix',evidence:[...chain,recipe.evidence]},fs);
            if(failed){unit.status='partial';unit.membership='unknown';unit.issues.push(...profile.issues);}
            profile.units.push(unit);
          }
        }
      }
      visiting.delete(name);visited.add(key);
      } finally {failed=priorFailure;}
    }
    for(const name of selected.length?selected:defaultTarget?[defaultTarget]:[])await target(name,0,variables);
    if(!defaultTarget&&!selected.length)issue('missing-target','No statically known Make target');
  }
  const scriptStack = new Set<string>();
  async function script(uri: string, args: string[], cwd: string, env: Record<string, string | undefined>, dialect: 'sh' | 'cmd', chain: BuildEvidence[], depth: number, exported = new Set(Object.keys(env))): Promise<{ env: Record<string, string | undefined>; cwd: string; exported:Set<string> } | undefined> {
    const key=fingerprintBuildInput([uri,args,cwd,env]);
    if(depth>32||scriptStack.has(key)){issue('script-cycle',`Script cycle/depth: ${uri}`);return;}
    const text=await read(uri);if(text===undefined)return;scriptStack.add(key);
    const local={...env},scopes:Record<string,string|undefined>[]=[],directories:string[]=[];
    const nameKey=(name:string)=>dialect==='cmd'?Object.keys(local).find(key=>key.toLowerCase()===name.toLowerCase())??name:name;
    const set=(name:string,value:string)=>{const key=nameKey(name);local[key]=value;exported.add(key);};
    const substitute=(value:string,evidence:BuildEvidence)=>{
      const variable=(name:string)=>{const key=nameKey(name);if(!(key in local)){issue('unknown-script-variable',`Missing script variable: ${name}`,evidence);return unknown;}usedEnvironment.add(key);return local[key]??'';};
      if(dialect==='cmd')return value.replace(/%~dp0/gi,decodeURIComponent(new URL(buildDirectory(uri)+'/').pathname).replace(/^\/([A-Za-z]:)/,'$1')).replace(/%([A-Za-z_]\w*)%|%([1-9])/g,(_m,name,position)=>name?variable(name):args[Number(position)-1]??(issue('missing-script-argument',`Missing argument ${position}`,evidence),unknown));
      // A shell-only parameter such as $@ must never reach Make as a target variable.
      if (/`|\$(?!\{[A-Za-z_]\w*\}|[A-Za-z_1-9])/.test(value)) {
        issue('unsupported-expression', 'Dynamic shell expression', evidence);
        return unknown;
      }
      return value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)|\$([1-9])/g,(_m,brace,name,position)=>position?args[Number(position)-1]??(issue('missing-script-argument',`Missing argument ${position}`,evidence),unknown):variable(brace??name));
    };
    try {
      for(const {text:original,line}of logicalLines(text,dialect==='cmd'?'^':'\\')){
        const evidence={uri,line,expression:original};if(++operations>20_000){issue('extraction-limited','Build statement limit',evidence);break;}
        let value=original.trim().replace(/^@/,'');
        if(!value||/^#!|^#|^::|^rem\b/i.test(value))continue;
        const redirected=dialect==='cmd'?/^echo\s+(.+?)\s*(>>|>)\s*("[^"]+"|[^\s<>]+)$/i.exec(value):undefined;
        if(redirected){
          const target=resolveBuildUri(cwd,substitute(redirected[3].replace(/^"|"$/g,''),evidence));
          const payload=substitute(redirected[1].trimEnd(),evidence);
          if(!/\.(?:cfg|mk)$/i.test(target)||/[;&|<>`!\u0000]/.test(payload+target)){issue('unsupported-statement','Echo has unresolved file effects',evidence);continue;}
          const previous=await read(target,evidence,true);
          const next=(redirected[2]==='>>'?previous??'':'')+payload+'\n';
          if(next.length>1_048_576||overlay.size>=128){issue('extraction-limited','Generated build metadata limit',evidence);continue;}
          overlay.set(metadataKey(target),next);continue;
        }
        if(/^echo(?:\b|\.)/i.test(value)){if(/[;&|<>`]|\$\(/.test(value))issue('unsupported-statement','Echo has shell side effects',evidence);continue;}
        if(/^setlocal(?:\s|$)/i.test(value)){if(/enabledelayedexpansion/i.test(value))issue('unsupported-statement','Delayed cmd expansion',evidence);scopes.push({...local});continue;}
        if(/^endlocal$/i.test(value)){const prior=scopes.pop();if(prior){for(const key of Object.keys(local))delete local[key];Object.assign(local,prior);}else issue('invalid-scope','Unexpected endlocal',evidence);continue;}
        if(dialect==='sh')value=value.replace(/\s+#.*$/,'');
        const assignment=dialect==='cmd'?/^(?:set\s+"?([A-Za-z_]\w*)=(.*?)"?|(?:(PATH)=|path\s+)(.*))$/i.exec(value):/^(?:export\s+)?([A-Za-z_]\w*)=(.*)$/.exec(value);
        if(assignment){
          const name = assignment[1] ?? assignment[3] ?? 'PATH', rhs = assignment[1] ? assignment[2] : assignment[4];
          // Interpret only this path idiom. Arbitrary command substitutions remain unknown.
          const scriptDir = dialect === 'sh' && /^"\$\(cd\s+(?:--\s+)?"\$\(dirname\s+(?:--\s+)?"\$\{BASH_SOURCE\[0\]\}"\)"\s+&&\s+pwd\)"$/.test(rhs);
          const raw = scriptDir ? makePath(buildDirectory(uri)) : substitute(rhs, evidence);
          // cmd SET preserves spaces, quotes and semicolon-separated PATH values.
          const wasExported = exported.has(name);
          set(name, dialect === 'cmd' || scriptDir ? raw : words(raw, 'posix', evidence).join(' '));
          if(dialect==='sh'&&!/^export\s+/.test(value)&&!wasExported)exported.delete(name);
          continue;
        }
        if(dialect==='sh'&&/^export\s+[A-Za-z_]\w*$/.test(value)){exported.add(value.split(/\s+/)[1]);continue;}
        // A trailing failure propagation clause does not change the make invocation.
        if (dialect === 'sh' && /^g?make\s/.test(value)) value = value.replace(/\s+\|\|\s+(?:return|exit)\s+\$\?$/, '');
        value=substitute(value,evidence);if(value.includes(unknown))continue;
        const argv=words(value,dialect==='cmd'?'windows':'posix',evidence);if(!argv.length)continue;
        if(argv.some(v=>/[;&|<>`]/.test(v))){issue('unsupported-statement','Compound shell statement',evidence);continue;}
        const commandText=argv.shift()!,command=commandText.toLowerCase();
        if(dialect==='cmd'&&/^(?:pause|timeout)$/i.test(command))continue;
        if(dialect==='cmd'&&/^(?:del|erase)$/.test(command)){
          for(const name of argv.filter(v=>!v.startsWith('/'))){const target=resolveBuildUri(cwd,name);
            if(/[?*]/.test(name)||!/\.(?:cfg|mk|o|obj|elf|map|srec|bin|exe)$/i.test(name)){issue('unsupported-statement',`Unresolved deletion: ${name}`,evidence);continue;}
            if(/\.(?:cfg|mk)$/i.test(name)){await read(target,evidence,true);overlay.set(metadataKey(target),undefined);}
          }continue;
        }
        if(command==='cd'||command==='pushd'){if(argv[0]?.toLowerCase()==='/d')argv.shift();if(command==='pushd')directories.push(cwd);if(argv.length===1)cwd=resolveBuildUri(cwd,argv[0]);else issue('unsupported-directory','Directory not resolved',evidence);}
        else if(command==='popd'){const prior=directories.pop();if(prior)cwd=prior;else issue('unsupported-directory','Unmatched popd',evidence);}
        else if(/^(?:.*[\\/])?g?make(?:\.exe)?$/.test(command))await make(argv,cwd,dialect==='cmd'?local:Object.fromEntries([...exported].map(name=>[name,local[name]])),[...chain,evidence],depth+1);
        else if(['sh','bash','call','.','source'].includes(command)||dialect==='cmd'&&/\.(?:bat|cmd)$/i.test(command)){
          const direct=/\.(?:bat|cmd)$/i.test(command),next=direct?commandText:argv.shift();if(!next){issue('missing-script','Script path missing',evidence);continue;}
          const shared=direct||['call','.','source'].includes(command),inherited=shared?local:Object.fromEntries([...exported].map(name=>[name,local[name]]));
          const result=await script(resolveBuildUri(cwd,next),argv,cwd,inherited,/\.(?:bat|cmd)$/i.test(next)?'cmd':'sh',[...chain,evidence],depth+1,shared?new Set(exported):new Set(Object.keys(inherited)));
          if(result&&shared){for(const key of Object.keys(local))delete local[key];Object.assign(local,result.env);cwd=result.cwd;exported=result.exported;}
          if(direct)break;
        }else issue('unsupported-statement',`Unresolved script statement: ${command}`,evidence);
      }
      return {env:local,cwd,exported};
    } finally {scriptStack.delete(key);}
  }
  if (entry.dialect === 'make') await make(['-f', entry.entryUri, ...entry.args], entry.cwdUri, environment, entry.evidence, 0);
  else await script(entry.entryUri, entry.args, entry.cwdUri, environment, entry.dialect, entry.evidence, 0);
  profile.units = [...new Map(profile.units.map(unit => [unit.id, unit])).values()];
  // Reaching some compile recipes does not prove the full target/link source set.
  profile.coverage = 'partial';
  profile.dependencies = [...dependencies].map(([uri, digest]) => ({ uri, digest }));
  profile.units.forEach(unit => unit.dependencies.forEach(d => { if (!dependencies.has(d.uri)) profile.dependencies.push(d); }));
  profile.relevantEnvironment = [...usedEnvironment].filter(name => environment[name] !== undefined).sort();
  profile.unresolvedArtifacts=[...new Set(profile.unresolvedArtifacts??[])];
  profile.fingerprint = fingerprintBuildInput([MAKE_EXTRACTION_VERSION, entry, profile.units.map(u => u.fingerprint), profile.dependencies, profile.relevantEnvironment.map(name => [name, environment[name]]), profile.issues,profile.unresolvedArtifacts]);
  return profile;
}
