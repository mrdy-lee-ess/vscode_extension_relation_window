import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { emittedSourceLines } from './compiler-lines';
import { compileArguments } from './build-output';
import { BuildProfile, canUseCompileOptions, fingerprintBuildInput, normalizeCompileContext, splitBuildWords } from './build-context';
import type { ObservedInputs } from './build-input-discovery';

type Unit = ObservedInputs['units'][number];
type Origin = 'terminal'|'database'|'ninja'|'process'|'peer'|'repeat'|'define'|'include';
export type Compilation = {
  object:string; source:string; stamp:string;
  argv?:string[]; cwd?:string; origin?:Origin;
  // Usually all objects use the same header revision. Store only exceptions.
  inputOverrides?:[string,string][];
  tables?: import('./compiler-lines').CompilerTables;
  emitted?:number[];
  macroConditions?:[number,boolean][];
  lineOrigin?:'local';
  headerInputDigest?:string;
};
type Command = { argv:string[]; origin:Origin; cwd?:string; file?:string; time?:number };
const gcc = /^(?:[\w.+-]+-)?gcc(?:\.exe)?$/i;
const local = (file:string) => process.platform==='darwin' && file.startsWith('/tmp/') ? '/private'+file : file;
const resolve = (dir:string,file:string) => local(path.resolve(dir,file));

// The worker receives an invocation hash, never the shell transcript.
export function usesDefaultMake(command:string) {
  const words=splitBuildWords(command,'posix',true);
  return !!words?.length && /^(?:g|gnu)?make$/.test(path.basename(words[0])) &&
    !words.slice(1).some(arg=>/^(?:--(?:file|makefile|eval|directory)|-[^-]*[fCE]|MAKEFILES?=|MAKEFLAGS=)/.test(arg));
}

export function compilerLine(line:string) {
  // Retain just a complete invocation. Never save arbitrary terminal output.
  if (line.length>65536 || !line.includes('gcc')) return;
  const raw=line.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[\d;?]*[a-zA-Z]/g,'').trim()
    .replace(/^\[\d+\/\d+\]\s+/,'');
  if (!/^(?:\S*[/\\])?[\w.+-]*gcc(?:\.exe)?\s/.test(raw) || !/\s-o\s/.test(raw)) return;
  const argv=splitBuildWords(raw,'posix',true);
  if (argv && supported(argv)) return raw;
}
function supported(argv:string[]) {
  // Decline a whole command rather than storing an apparent credential
  // or applying an incomplete subset of the preprocessor options.
  if (argv.some((a,i)=>(a.startsWith('-D') || argv[i-1]==='-D') &&
    /(?:PASSWORD|PASSWD|SECRET|API_?KEY|AUTH_?TOKEN|ACCESS_?TOKEN|API_?TOKEN|PRIVATE_?KEY)=/i.test(a))) return false;
  return argv.length<=4096 && gcc.test(path.basename(argv[0]??'')) &&
    argv.filter(a=>a==='-o').length===1 && argv.every(a=>!/^[@#]|^-(?:E|S|M|MM)$|[*?\[\]{}\0\r\n]/.test(a));
}
export { supported as supportedCompilerCommand };
function output(argv:string[]) {return argv[argv.indexOf('-o')+1];}

// The caller has already matched the source, output and working directory.
// CMake can omit the dependency bookkeeping from compile_commands.json.
function compilerOptions(argv:string[]) {
  const input=compileArguments(argv).inputs;
  const flags:string[]=[];
  for(let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if (/^-(?:o|M[FQT])$/.test(arg)) {i++;continue;}
    if (/^-(?:c|M(?:MD|D|P)|M[FQT].+)$/.test(arg) || input.has(arg)) continue;
    flags.push(arg);
    if (/^-(?:[DUIx]|iquote|isystem|idirafter|include|imacros)$/.test(arg)) flags.push(argv[++i]);
  }
  return flags;
}
export function sameCompilerOptions(a:string[],b:string[]) {
  return JSON.stringify(compilerOptions(a))===JSON.stringify(compilerOptions(b));
}

export function explicitLink(lines:readonly string[],file:string,artifacts:Map<string,number>,root:string) {
  const matches:Set<string>[]=[];
  for(const line of lines) {
    if (/\s-c\s/.test(line)) continue;
    const argv=splitBuildWords(line,'posix',true);
    if (!argv || !supported(argv)) continue;
    // Without a MAP, never infer a complete object set through local
    // libraries, response files, direct compilation or linker forwarding.
    if (argv.slice(1).some(a=>/\.(?:a|so|c|s|cpp)$/i.test(a) || /^-l(?!m$)|^-Xlinker|^-(?:shared|r)$/.test(a) ||
        a.startsWith('-Wl,') && a.slice(4).split(',').some(x=>/\.(?:o|obj|a|so)$/i.test(x) || /^@|^-l|^--library(?:=|$)/.test(x)))) continue;
    const dst=output(argv), objects=argv.filter(x=>/\.(?:obj|o)$/i.test(x) && !x.startsWith('-'));
    if (!dst || !objects.length || path.isAbsolute(dst) || path.normalize(dst).startsWith('..')) continue;
    const base=file.slice(0,-path.normalize(dst).length);
    if (!base.endsWith(path.sep) || !base.startsWith(root+path.sep) || resolve(base,dst)!==file) continue;
    const inputs=objects.map(x=>resolve(base,x));
    if(inputs.every(x=>artifacts.has(x))) matches.push(new Set(inputs));
  }
  return matches.length===1?matches[0]:undefined;
}

function database(text:string,time:number,add:(c:Command)=>void) {
  const entries:unknown=JSON.parse(text);
  if (!Array.isArray(entries) || entries.length>50000) return;
  for (const e of entries) {
    if(typeof e?.file!=='string'||!e.file.endsWith('.c')||typeof e.directory!=='string'||!path.isAbsolute(e.directory)) continue;
    const argv=Array.isArray(e.arguments)&&e.arguments.every((s:unknown)=>typeof s==='string') ? e.arguments :
      typeof e.command==='string' && e.command.length<=65536 ? splitBuildWords(e.command,'posix',true):undefined;
    if (argv && supported(argv) && (!e.output || e.output===output(argv)))
      add({argv,cwd:local(e.directory),file:e.file,time,origin:'database'});
  }
}

// Interpret only direct CMake GCC edges with the standard, verified rule order.
// No Ninja evaluation, includes, launchers or execution of project commands.
function ninja(text:string,rules:string,cwd:string,time:number,objects:Set<string>,add:(c:Command)=>void) {
  const compilers=new Map<string,string>();
  for(const m of rules.matchAll(/^rule (\S+)\r?\n((?:  [^\n]*\n)+)/gm)) {
    const driver=/^  command = (?:\$\{LAUNCHER\}\$\{CODE_CHECK\})?(\S+) \$DEFINES \$INCLUDES \$FLAGS -MD -MT \$out -MF \$DEP_FILE -o \$out -c \$in\r?$/m.exec(m[2])?.[1];
    if (driver && gcc.test(path.basename(driver))) compilers.set(m[1],driver);
  }
  for(const m of text.matchAll(/^build ([^ $:\n]+): (\S+) ([^ $\n]+\.c)(?: \|\|? [^\n]*)?\r?\n((?:  [^\n]*\n)+)/gm)) {
    const driver=compilers.get(m[2]);
    if(!driver || !objects.has(resolve(cwd,m[1])) || /\$|^  (?:LAUNCHER|CODE_CHECK) =/m.test(m[4])) continue;
    const flags=['DEFINES','INCLUDES','FLAGS'].map(k=>new RegExp('^  '+k+' = (.*)$','m').exec(m[4])?.[1]??'').join(' ');
    const args=splitBuildWords(flags,'posix',true);
    if(args) add({origin:'ninja',time,cwd,argv:[driver,...args,'-o',m[1],'-c',m[3]]});
  }
}

export function matchCompilers(root:string,units:Unit[],artifacts:Map<string,number>,lines:readonly string[],
    ninjaCommands:readonly string[]=[]) {
  const objects=new Set(units.map(u=>path.join(root,u.object)));
  const commands=new Map<string,Command[]>(), anchors=new Set<string>();
  const add=(c:Command)=>{
    if (!supported(c.argv)) return;
    const out=output(c.argv);
    if (!out || !/\.o(bj)?$/i.test(out) || !c.argv.includes('-c')) return;
    const key=path.basename(out),arr=commands.get(key)??[];
    arr.push(c);commands.set(key,arr);
  };
  for (const line of lines) {
    const argv=splitBuildWords(line,'posix',true);
    if (argv && supported(argv)) add({argv,origin:'terminal'});
  }
  let bytes=0;
  const read=(file:string)=>{
    if (!artifacts.has(file) || (bytes+=statSync(file).size)>80*1024*1024) throw Error('Build metadata unavailable');
    return readFileSync(file,'utf8');
  };
  for(const [file,time]of artifacts) {
    try {
      if(path.basename(file)==='compile_commands.json' && statSync(file).size<=16*1024*1024) database(read(file),time,add);
      if(path.basename(file)==='build.ninja') {
        const dir=path.dirname(file),rules=path.join(dir,'CMakeFiles','rules.ninja');
        if(artifacts.has(rules)) ninja(read(file),read(rules),dir,Math.max(time,artifacts.get(rules)!),objects,add);
      }
    } catch { /* Unsupported or incomplete metadata cannot establish a command. */ }
  }
  if(bytes>80*1024*1024) {
    for (const [key,list] of commands) commands.set(key,list.filter(c=>c.origin==='terminal'));
  }
  // Only a direct Ninja build has a second process channel. Prefer its
  // unflattened recipe. A sample cannot resolve conflicting recipes.
  const known=new Set(commands.keys());
  for (const line of ninjaCommands) {
    const argv=splitBuildWords(line,'posix',true);
    if (argv && supported(argv) && !known.has(path.basename(output(argv)??''))) add({origin:'process',argv});
  }
  const candidates:{u:Unit;c:Command;src:string;out:string;dirs:string[]}[]=[];
  let comparisons=0;
  for(const u of units) {
    const file=path.join(root,u.source), object=path.join(root,u.object);
    for(const c of commands.get(path.basename(object))??[]) {
      if (++comparisons>100000) return;
      if (c.origin==='process' && !u.ninjaCwd) continue;
      const parsed=compileArguments(c.argv);
      if(!parsed.compile || parsed.ambiguous || parsed.inputs.size!==1 || c.time && c.time>artifacts.get(object)!) continue;
      const src=[...parsed.inputs][0],out=output(c.argv);
      if(path.basename(src)!==path.basename(file))continue;
      const matches=(dir:string)=>resolve(dir,out)===object && (resolve(dir,src)===file ||
        (c.origin==='terminal' && src===u.mountedSource)) &&
        (!c.file || resolve(dir,c.file)===file);
      const dirs=new Set<string>();
      if(c.cwd) {
        if((c.cwd===root || c.cwd.startsWith(root+path.sep)) && matches(c.cwd)) dirs.add(c.cwd);
      } else {
        for(const [raw,actual] of [[src,file],[out,object]]) {
          const tail=path.normalize(raw);
          if(path.isAbsolute(tail)||tail.startsWith('..')||!actual.endsWith(path.sep+tail))continue;
          const dir=path.resolve(actual.slice(0,-tail.length));
          if((dir===root || dir.startsWith(root+path.sep)) && matches(dir)){dirs.add(dir);anchors.add(dir);}
        }
      }
      candidates.push({u,c,src,out,dirs:[...dirs]});
    }
  }
  // A recursive Make log can print the same relative pair in multiple
  // directories. A single invocation must identify exactly one object.
  const bindings=new Map<Command,string>();
  const found=new Map<string,Command>(),conflicts=new Set<string>();
  for(const {u,c,src,out,dirs} of candidates) {
    if(!c.cwd && !dirs.length)for(const dir of anchors) {
      if (++comparisons>250000) return;
      if(resolve(dir,out)===path.join(root,u.object) && (resolve(dir,src)===path.join(root,u.source)||
          src===u.mountedSource)) dirs.push(dir);
    }
    if(dirs.length!==1 || c.origin==='process' && dirs[0]!==u.ninjaCwd)continue;
    const bound=bindings.get(c);
    if(bound && bound!==u.object) {
      conflicts.add(bound);
      conflicts.add(u.object);
      continue;
    }
    bindings.set(c,u.object);
    const old=found.get(u.object);
    if(old?.origin==='terminal' && c.origin!=='terminal')continue;
    if(old && (old.cwd!==dirs[0] || !sameCompilerOptions(old.argv,c.argv))) conflicts.add(u.object);
    found.set(u.object,{...c,cwd:dirs[0]});
  }
  for(const key of conflicts)found.delete(key);
  return {found,known};
}

// Only consume intermediates witnessed in this build, in the same directory
// as the matched object. Never follow paths from a GCC line marker.
export function readCompilerLines(inventory:Map<string,number>, since:number) {
  let bytes=0;
  return (object:string,argv:string[],inputsCurrent:(time:number)=>boolean, row?: Compilation) => {
    if (!argv.includes('-save-temps=obj') || argv.includes('-P')) return;
    const file=object.replace(/\.(?:o|obj)$/i,'.i'), time=inventory.get(file);
    if (time===undefined || time<since || time>inventory.get(object)! || !inputsCurrent(time)) return;
    try {
      const size=statSync(file).size;
      if (size>8*1024*1024 || (bytes+=size)>128*1024*1024) return;
      return emittedSourceLines(readFileSync(file,'utf8'),[...compileArguments(argv).inputs][0],row);
    } catch { return; }
  };
}

export async function observedProfile(rootUri:string, target:string, records:Compilation[], inputs?:[string,string][], script?:BuildProfile['entry']) {
  const root=new URL(rootUri+'/'), id=script?.id ?? fingerprintBuildInput(['observed',rootUri,target]);
  const uri=(name:string)=>new URL(name.split('/').map(encodeURIComponent).join('/'),root).href;
  const units:BuildProfile['units']=[];
  const present=new Map<string,boolean>();
  async function exists(candidate:string) {
    if (!present.has(candidate)) {
      try {await lstat(new URL(candidate));present.set(candidate,true);}
      catch(e) {
        if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e;
        present.set(candidate,false);
      }
    }
    return present.get(candidate)!;
  }
  for(const row of [...records].sort((a,b)=>a.object<b.object?-1:a.object>b.object?1:0)) {
    const cwdUri=row.cwd?uri(row.cwd):rootUri;
    const argv=row.argv??['unknown'];
    const unit=await normalizeCompileContext({profileId:id,sourceUri:uri(row.source),outputUri:uri(row.object),cwdUri,argv,
      dialect:'posix',evidence:[{uri:uri(row.object),line:0,expression:row.origin??'No matching compiler command'}]},
      {list:async()=>[],readText:async()=>undefined,exists},compilerOptions(argv));
    if (inputs && (row.emitted || row.macroConditions) && canUseCompileOptions(unit)) {
      unit.macroConditions=row.macroConditions;
      unit.emitted=row.emitted;
      unit.tables=row.tables;
      unit.fingerprint=fingerprintBuildInput([unit.fingerprint,row.emitted,row.macroConditions,...(row.tables ? [row.tables] : [])]);
    }
    units.push(unit);
  }
  if(!units.some(canUseCompileOptions))return;
  const entry:BuildProfile['entry']=script ?? {id,rootUri,entryUri:uri(target),cwdUri:rootUri,dialect:'make-output',args:[],evidence:[]};
  const conditionInputs=inputs?.map(([name,hash]):[string,string]=>[uri(name),hash])
    .sort(([a],[b])=>a<b?-1:a>b?1:0);
  return {id,entry,units,observed:true,observedTarget:target,conditionInputs,coverage:'partial',dependencies:[],issues:[],relevantEnvironment:[],
    fingerprint:fingerprintBuildInput([id,units.map(u=>u.fingerprint),conditionInputs,...(script?[target]:[])])} satisfies BuildProfile;
}
