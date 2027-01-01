import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { releaseCompiler, startupMacros } from './object-conditions';
import type { PreprocessJob } from './automatic-preprocessing';
import type { ObservedInputs } from './build-input-discovery';
import type { Compilation } from './observed-compiler';

type Unit = ObservedInputs['units'][number];
export const estimated = (row:Compilation) => row.origin==='peer' || row.origin==='repeat' || row.origin==='define' || row.origin==='include';

// Only rewrite the input, output and per-object bookkeeping. Never substitute
// arbitrary substrings in a define, include path or other compiler option.
function transfer(root:string,from:Unit,to:Unit,row:Compilation) {
  const a=from.dep!, b=to.dep!, cwd=path.join(root,row.cwd!);
  if (path.resolve(cwd,b.output)!==path.join(root,to.object) ||
      (b.input!==to.mountedSource && path.resolve(cwd,b.input)!==path.join(root,to.source))) return;
  const args=row.argv!.slice();
  let input=false,output=false;
  for (let i=1;i<args.length;i++) {
    const arg=args[i];
    const opt=/^(-M[FQT]|-o|-Wa,-alms=)(.*)$/.exec(arg);
    if (opt) {
      const kind=opt[1], part=opt[2] || args[++i];
      if (!part) return;
      let value=b.output;
      if (kind==='-MF') {
        if (path.resolve(cwd,part)!==a.file || path.isAbsolute(part)) return;
        value=(part.startsWith('./')?'./':'')+path.relative(cwd,b.file);
      } else if (kind==='-Wa,-alms=') {
        const name=path.parse(a.output).name+'.lst';
        if (path.basename(part)!==name) return;
        value=part.slice(0,-name.length)+path.parse(b.output).name+'.lst';
      } else {
        if (part!==a.output) return;
        if (kind==='-o') output=true;
      }
      args[i]=(opt[2]?kind:'')+value;
    } else if (/^-(?:[DUIx]|iquote|isystem|idirafter|include|imacros)$/.test(arg)) i++;
    else if (arg===a.input) { args[i]=b.input; input=true; }
  }
  if (input && output) return args;
}

// GCC's producer text is only a veto on incompatible builds. It omits
// preprocessor flags, so even a unique match must stay visibly provisional.
export function estimateCommands(root:string,units:Unit[],rows:Compilation[],known:Set<string>,
    inventory:Map<string,number>,fresh:(t:number)=>boolean,previous:Map<string,Compilation>,repeat:boolean) {
  const jobs:PreprocessJob[]=[];
  type Signature={id:string;macros?:string;release?:boolean};
  const signatures=new Map<string,Signature|undefined>();
  let bytes=0,checks=0;
  function signature({object:file,source}:Unit):Signature|undefined {
    if (signatures.has(file)) return signatures.get(file);
    signatures.set(file,undefined);
    try {
      const full=path.join(root,file),size=statSync(full).size;
      if (size>8*1024*1024 || (bytes+=size)>64*1024*1024) return;
      const obj=readFileSync(full), at=obj.indexOf('\0GNU C');
      if(at<0) {
        const id=releaseCompiler(obj);
        if(!id)return;
        const result={id,release:true};
        signatures.set(file,result);
        return result;
      }
      if (obj.readUInt32LE(0)!==0x464c457f || obj.indexOf('\0GNU C',at+1)>=0) return;
      const end=obj.indexOf(0,at+1);
      if (end<0 || end-at>4096) return;
      const id=obj.toString('utf8',at+1,end);
      if (!/^GNU C\d* [\d.]+ .*-[a-z]/.test(id)) return;
      const macros=obj.includes('.debug_macro\0') ? startupMacros(obj,source) : undefined;
      const result={id,macros};
      signatures.set(file,result);
      return result;
    } catch { return; }
  }
  const live=(u:Unit)=>u.dep && fresh(inventory.get(path.join(root,u.object))!);
  const peers=units.map((unit,i)=>({unit,row:rows[i]})).filter(({unit,row})=>
    live(unit) && row.stamp && row.origin==='terminal' && row.argv && row.cwd!==undefined);
  const sourceDirs=new Set(peers.map(p=>path.posix.dirname(p.unit.source)));
  for (let i=0;i<units.length;i++) {
    const u=units[i],row=rows[i];
    if (row.argv || !row.stamp || !live(u) || known.has(path.basename(u.object))) continue;
    const old=previous.get(u.object);
    let probe:PreprocessJob['probe'],peerMacros:string|undefined;
    if (repeat && old?.argv && old.cwd!==undefined && old.source===u.source && !estimated(old) &&
        !old.inputOverrides && old.stamp.split('-')[1]===row.stamp.split('-')[1]) {
      row.argv=old.argv; row.cwd=old.cwd; row.origin='repeat';
    } else {
      const id=signature(u);
      if (!id || peers.length<2) continue;
      // Compare all observed C peers at the closest common source directory
      // with at least two samples. Any disagreement vetoes this candidate.
      const folder=path.posix.dirname(u.source);
      // A parent source with peers only in child directories cannot inherit
      // their flags on its own. Require an independent file-specific match.
      const nested=!id.macros && !sourceDirs.has(folder);
      if(!id.macros && !u.mountedSource) probe=nested?'define':id.release?'file':'optional';
      if((nested || id.release) && !probe)continue;
      let matches=0, proposal:string[]|undefined, cwd:string|undefined;
      for(let dir=folder;;dir=path.posix.dirname(dir)) {
        matches=0;
        for(const {unit,row:sample} of peers) {
          if (++checks>100000) return jobs;
          if (!id.macros && (nested ? path.posix.dirname(unit.object)!==path.posix.dirname(u.object)
              : path.posix.dirname(unit.source)!==dir)) continue;
          if (dir!=='.' && !unit.source.startsWith(dir+'/')) continue;
          if (path.resolve(root,sample.cwd!,u.dep!.output)!==path.join(root,u.object)) continue;
          const args=transfer(root,unit,u,sample);
          const other=signature(unit);
          if (!args || other?.id!==id.id || !!other.macros!==!!id.macros || proposal &&
            (peerMacros!==other.macros || cwd!==sample.cwd || args.length!==proposal.length || args.some((a,n)=>a!==proposal![n]))) {
            matches=-1;break;
          }
          proposal=args; cwd=sample.cwd;peerMacros=other.macros;matches++;
        }
        // Only startup macro evidence allows widening to a parent directory.
        if (matches<0 || matches>=2 || !id.macros || dir==='.') break;
      }
      if (matches<2 || !proposal || old?.argv && (old.source!==u.source || old.cwd!==cwd)) continue;
      // A different -g3 signature requires proof of exactly one additional
      // string definition. Do not accept an ordinary peer or include retry.
      if (peerMacros!==id.macros) {
        if(u.mountedSource) continue;
        probe='define';
      } else if(peerMacros && !u.mountedSource) probe='optional';
      row.argv=proposal; row.cwd=cwd; row.origin='peer';
    }
    jobs.push({row,probe,peerMacros,inputs:[u.source,...u.headers],mounted:u.mountedSource,time:inventory.get(path.join(root,u.object))!});
  }
  return jobs;
}
