import path from 'node:path';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { objectConditions } from './object-conditions';
import { emittedSourceLines } from './compiler-lines';
import { estimated } from './command-recovery';
import { supportedCompilerCommand, type Compilation } from './observed-compiler';
import { agreesWithMake, missingInclude, primaryStrings, stringDefine } from './file-options';

// Only use a toolchain already on the extension host's PATH. A build log,
// compilation database or workspace cannot specify an executable to launch.
export function localPreprocessor(root:string, driver:string, search:string) {
  root=realpathSync(root);
  const name=path.basename(driver);
  if (!/^(?:[\w.+]+(?:-[\w.+]+)*-)?gcc$/.test(name)) return;
  const outside=(p:string)=>p!==root && !p.startsWith(root+path.sep);
  for (const dir of search.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    let gcc:string;
    try { gcc=realpathSync(path.join(dir,name)); } catch { continue; }
    try {
      if (!outside(gcc) || (driver!==name && (!path.isAbsolute(driver) || realpathSync(driver)!==gcc))) return;
      const cpp=realpathSync(path.join(dir,name.replace(/gcc$/,'cpp')));
      if (outside(cpp) && path.dirname(gcc)===path.dirname(cpp) && statSync(cpp).isFile()) return cpp;
    } catch { return; }
    return;
  }
}

// Construct a new, stdout-only CPP invocation. Never replay a compiler line,
// forward a specs file, expand response files or run a shell.
export function preprocessingArgs(argv:string[],source:string) {
  if (!source.endsWith('.c') || /^[-@]/.test(source)) return;
  const args=['-E','-x','c','-MD','-MF','-','-MT','__dynsight__'];
  let input=false;
  for(let i=1;i<argv.length;i++) {
    const arg=argv[i];
    if (arg===source && !input) {input=true;continue;}
    if (/^-(o|M[FQT])$/.test(arg)) {if (!argv[++i]) return; continue;}
    if (/^-(?:M(?:D|MD|P|[FQT].+)|c|g(?:gdb)?\d*|Wa,-alms=[^,]+|W(?!p,)[\w=,-]+|pedantic|specs=(?:nano|nosys)\.specs|fmacro-prefix-map=[^=]+=.*)$/.test(arg)) continue;
    const option=/^(-isystem|-iquote|-idirafter|-[DUI])(.*)$/.exec(arg);
    if (option) {
      const value=option[2] || argv[++i];
      if (!value || /^[-@]/.test(value) || /[\0\r\n]/.test(value)) return;
      if (option[2]) args.push(arg);
      else args.push(arg,value);
      continue;
    }
    if (!/^-(?:O(?:[0123gzs]|fast)?|std=(?:gnu|c)\w+|m(?:cpu|arch|tune|fpu|float-abi|abi)=[\w.+-]+|m(?:thumb|arm|little-endian|big-endian|soft-float|hard-float|fix-cortex-m3-ldrd)|f(?:no-)?(?:omit-frame-pointer|(?:un)?signed-(?:char|bitfields)|short-enums|function-sections|data-sections|strict-aliasing|common|align-functions=\d+))$/.test(arg)) return;
    args.push(arg);
  }
  return input ? [...args,source] : undefined;
}

export function canonical(file:string) {
  return process.platform==='darwin' && file.startsWith('/tmp/') ? '/private'+file : file;
}

function compilerInputs(root:string,cwd:string,output:string) {
  const sep='\n__dynsight__:';
  const at=output.lastIndexOf(sep);
  if (at<0 || !output.endsWith('\n')) return;
  const rule=output.slice(at+sep.length).replace(/\\\r?\n/g,' ').trim();
  if (/[\r\n]/.test(rule)) return;
  const actual:string[]=[];
  for (const token of rule.match(/(?:\\[ \t#:\\]|[^ \t])+/g)??[]) {
    const file=canonical(path.resolve(cwd,token.replace(/\\([ \t#:\\])/g,'$1').replace(/\$\$/g,'$')));
    if (!file.startsWith(root+path.sep))continue;
    actual.push(path.relative(root,file));
  }
  return {actual,at};
}

export function verifiedLines(root:string,cwd:string,source:string,inputs:string[],output:string,ordered=false,
    evidence?: import('./compiler-lines').TableEvidence) {
  const deps=compilerInputs(root,cwd,output);
  if(!deps)return;
  const {actual,at}=deps, unique=new Set(actual);
  if(ordered ? actual.length!==inputs.length || inputs.some((n,i)=>n!==actual[i]) :
      unique.size!==inputs.length || !inputs.every(f=>unique.has(f)))return;
  return emittedSourceLines(output.slice(0,at+1),source,evidence);
}

// Some C files include implementation fragments. Bind these to the header
// replay without adding them to the C/H index or weakening verifiedLines.
export function headerInputDigest(root:string,cwd:string,inputs:string[],output:string,time=Infinity) {
  const deps=compilerInputs(root,cwd,output);
  if(!deps)return;
  const extra=new Set(deps.actual);
  for(const name of inputs)if(!extra.delete(name))return;
  if(!extra.size || extra.size>256)return;
  let bytes=0;
  const hash=createHash('sha256');
  for(const name of extra) {
    const file=path.resolve(root,name);
    if(!/\.inc$/i.test(name) || realpathSync(file)!==file)return;
    const stat=statSync(file);
    if(!stat.isFile() || stat.mtimeMs>time || (bytes+=stat.size)>8*1024*1024)return;
    hash.update(JSON.stringify([name,stat.size])).update(readFileSync(file));
  }
  return hash.digest('hex');
}

const run=promisify(execFile);
export type PreprocessJob={row:Compilation;inputs:string[];mounted?:string;time:number;probe?:'define'|'file'|'optional';peerMacros?:string};

// Run in the build-observation worker, with a bounded number of local CPP children.
export async function preprocessBuild(root:string,search:string,jobs:PreprocessJob[],defaultMake:boolean) {
  const tools=new Map<string,string|undefined>();
  let bytes=0,next=0;
  // Object decoding is synchronous. Reuse storage across all translation units.
  let buffer=Buffer.alloc(0);
  const deadline=Date.now()+20000;
  async function processOne(job:PreprocessJob) {
    const {row,inputs,mounted,time,probe}=job;
    if (!row.argv || row.cwd===undefined || Date.now()>=deadline || bytes>=128*1024*1024) return;
    const driver=row.argv[0],cwd=path.resolve(root,row.cwd);
    const source=row.argv.find(arg=>arg===mounted || (arg.endsWith('.c') && canonical(path.resolve(cwd,arg))===path.join(root,row.source)));
    if (!source) return;
    const args=preprocessingArgs(row.argv,source);
    if (!args) return;
    // A repeat already has the actual prior invocation and identical
    // object bytes. Only peer-derived guesses need the Make veto here.
    const compatible=()=>!defaultMake || (row.origin!=='peer' && row.origin!=='include') ||
      agreesWithMake(root,cwd,row.object,time,row.source,row.argv!);
    if (!tools.has(driver)) tools.set(driver,localPreprocessor(root,driver,search));
    const exe=tools.get(driver);
    if (!exe) {
      if((probe && probe!=='optional') || !compatible())return;
      const file=path.join(root,row.object),src=path.join(root,row.source);
      const size=statSync(file).size;
      if (size>8*1024*1024 || statSync(src).size>2*1024*1024 || (bytes+=size)>128*1024*1024) return;
      if (size>buffer.length) buffer=Buffer.allocUnsafe(Math.max(size,512*1024));
      const fd=openSync(file,'r');
      try { if (readSync(fd,buffer,0,size,0)!==size) return; }
      finally { closeSync(fd); }
      const conditions=objectConditions(buffer.subarray(0,size),row.source,readFileSync(src,'utf8'));
      if (conditions && statSync(file).mtimeMs===time && inputs.every(n=>statSync(path.join(root,n)).mtimeMs<=time)) {
        row.macroConditions=conditions;
      }
      return;
    }
    if (source===mounted) args[args.length-1]=path.join(root,row.source);
    const preprocess=async(options:string[])=>{
      const {stdout}=await run(exe,options,{cwd,env:{PATH:path.dirname(exe),LC_ALL:'C'},timeout:2000,
        maxBuffer:8*1024*1024,encoding:'buffer'});
      bytes+=stdout.length;
      if(bytes>128*1024*1024)throw Error('Preprocessing limit');
      return stdout.toString('utf8');
    };
    let output:string|undefined,flag:string|undefined,expanded:{text:string;line:number}|undefined;
    try { output=await preprocess(args); }
    catch(error) {
      const failure=error as {code?:number;stderr?:Buffer};
      if(!probe || probe==='define' || failure.code!==1 || !failure.stderr)return;
      flag=missingInclude(root,cwd,inputs,failure.stderr.toString());
      if(!flag)return;
    }
    if(probe && output) {
      const {gap}=primaryStrings(output,source);
      if(gap) {
        if(!defaultMake)return;
        const define=stringDefine(root,cwd,row.object,time,gap,inputs,row.argv,job.peerMacros);
        if(!define)return;
        ({flag,expanded}=define);
      } else if(probe!=='optional')return;
    }
    const facts: import('./compiler-lines').TableEvidence = {};
    const verify=(text:string)=>verifiedLines(root,cwd,args.at(-1)!,inputs,text,estimated(row),facts);
    let lines:number[]|undefined;
    if(flag) {
      if(row.argv.includes(flag))return;
      const at=row.argv.findIndex(a=>/^-M(?:MD|D|[FQT])/.test(a) || a==='-c');
      if(at<1)return;
      // Prefer the normal append position. Only a replay in the original
      // dependency order can establish precedence between shadowing headers.
      const positions=[at];
      if(!expanded) for(let i=1;i<row.argv.length;i++) {
        if(!row.argv[i].startsWith('-I'))continue;
        positions.push(i);
        if(row.argv[i]==='-I')i++;
        positions[0]=Math.max(at,i+1);
      }
      for(const index of positions.slice(0,9)) {
        if(Date.now()>=deadline)return;
        const candidate=row.argv.slice();
        candidate.splice(index,0,flag);
        const retry=preprocessingArgs(candidate,source);
        if(!retry || !supportedCompilerCommand(candidate))return;
        try { output=await preprocess(retry); }
        catch(error) {
          if((error as {code?:number}).code===1)continue;
          return;
        }
        lines=verify(output);
        if(!lines)continue;
        const check=primaryStrings(output,source,expanded);
        if(check.gap || expanded && !check.expanded)return;
        row.argv=candidate;
        break;
      }
      if(!lines)return;
      row.origin=expanded?'define':'include';
    } else if(output)lines=verify(output);
    if(!lines && output && !estimated(row) && statSync(path.join(root,row.object)).mtimeMs===time)
      row.headerInputDigest=headerInputDigest(root,cwd,inputs,output,time);
    if (!lines || !compatible() || statSync(path.join(root,row.object)).mtimeMs!==time ||
        inputs.some(name=>statSync(path.join(root,name)).mtimeMs>time)) return;
    row.tables=facts.tables;
    row.emitted=lines;
    row.lineOrigin='local';
  }
  async function drain() {
    while (next<jobs.length && Date.now()<deadline && bytes<128*1024*1024) {
      try { await processOne(jobs[next++]); }
      catch { /* Missing tool, moved input, timeout or preprocessing error: keep static analysis. */ }
    }
  }
  // A fourth CPP slot shortens long startup queues on larger hosts.
  const slots=availableParallelism()>=8 ? 4 : 3;
  await Promise.all(Array.from({length:slots},drain));
}
