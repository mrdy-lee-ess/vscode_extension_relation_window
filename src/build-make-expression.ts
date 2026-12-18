import { splitBuildWords } from './build-context';

export const unknownBuildValue = '\u0000';
export interface MakeVariable { value: string; simple: boolean; origin: 'environment' | 'file' | 'command' | 'default' | 'automatic'; exported?: boolean }
// GNU Make defines additional tool defaults and manages some variables itself.
// Missing entries for those names do not establish an "undefined" origin.
const unmodeledMakeVariables = new Set([
  'SHELL', 'MAKE_COMMAND', 'MAKE_HOST', 'MAKE_VERSION', 'MAKELEVEL', 'MAKE_RESTARTS',
  'MAKEFLAGS', 'GNUMAKEFLAGS', 'MAKEFILES', 'MAKEOVERRIDES', 'MFLAGS', 'MAKE_TERMOUT', 'MAKE_TERMERR',
  'ARFLAGS', 'CHECKOUT,v', 'CO', 'COFLAGS', 'CTANGLE', 'CWEAVE', 'F77', 'F77FLAGS', 'FC', 'GET',
  'LEX', 'LINT', 'M2C', 'MAKEINFO', 'OBJC', 'OUTPUT_OPTION', 'PC', 'RM', 'SUFFIXES', 'TANGLE',
  'TEX', 'TEXI2DVI', 'WEAVE', 'YACC'
]);
export function makePattern(pattern: string, value: string): string | undefined {
  const at=pattern.indexOf('%');
  if(at<0)return pattern===value?'':undefined;
  const start=pattern.slice(0,at),end=pattern.slice(at+1);
  return value.startsWith(start)&&value.endsWith(end)&&value.length>=start.length+end.length?value.slice(start.length,value.length-end.length):undefined;
}
// Deliberately evaluates data only. There is no shell, compiler or Make execution.
export async function expandMake(text: string, variables: Map<string, MakeVariable>, automatic: Record<string,string>,
  control: { step(): boolean; issue(message:string):void; read(path:string):Promise<string|undefined>; absolute(path:string):string|undefined; environment(name:string):void; evaluate?(text:string):Promise<void>; wildcard?(pattern:string):Promise<string|undefined> }, seen=new Set<string>(), nesting=0): Promise<string> {
  const fail=(message:string)=>{control.issue(message);return unknownBuildValue;};
  if(!control.step()||seen.size>32||nesting>32||text.length>65_536)return fail('Build variable expansion limit');
  const expand=(value:string)=>expandMake(value,variables,automatic,control,seen,nesting+1);
  const words=(value:string)=>value.trim().split(/\s+/).filter(Boolean);
  async function reference(body:string):Promise<string>{
    if(Object.hasOwn(automatic,body))return automatic[body];
    const fn=/^([\w-]+)\s+([\s\S]*)$/.exec(body);
    if(fn){
      const parts:string[]=[];let start=0,depth=0;
      for(let i=0;i<fn[2].length;i++){if(fn[2][i]==='('||fn[2][i]==='{')depth++;else if(fn[2][i]===')'||fn[2][i]==='}')depth--;else if(fn[2][i]===','&&!depth){parts.push(fn[2].slice(start,i));start=i+1;}}
      parts.push(fn[2].slice(start));
      if(fn[1]==='eval'){
        if(!control.evaluate)return fail('Make eval is unavailable in this context');
        const value=await expand(fn[2]);if(value.includes(unknownBuildValue))return unknownBuildValue;
        await control.evaluate(value);return '';
      }
      if(fn[1]==='call'){
        const name=(await expand(parts[0]??'')).trim(),variable=variables.get(name);
        if(!variable||seen.has(name))return fail(`Cannot statically evaluate Make call ${name}`);
        const scoped=new Map(variables);scoped.set('0',{value:name,simple:true,origin:'automatic'});
        for(let n=1;n<parts.length;n++)scoped.set(String(n),{value:await expand(parts[n]),simple:true,origin:'automatic'});
        return expandMake(variable.value,scoped,automatic,{...control,evaluate:undefined},new Set([...seen,name]),nesting+1);
      }
      if(fn[1]==='if'){const condition=await expand(parts[0]);if(condition.includes(unknownBuildValue))return unknownBuildValue;return expand(condition.trim()?parts[1]??'':parts[2]??'');}
      if(fn[1]==='foreach'){
        const name=(await expand(parts[0]??'')).trim(),list=await expand(parts[1]??'');
        if((name+list).includes(unknownBuildValue))return unknownBuildValue;
        if(!/^[A-Za-z_][\w.-]*$/.test(name)||parts.length<3)return fail('Unresolved Make foreach variable or body');
        const scoped=new Map(variables),localSeen=new Set(seen);localSeen.delete(name);
        let result='',first=true;
        for(const word of words(list)){
          if(!control.step())return fail('Make foreach evaluation limit');
          scoped.set(name,{value:word,simple:true,origin:'automatic'});
          const item=await expandMake(parts.slice(2).join(','),scoped,automatic,{...control,evaluate:undefined},localSeen,nesting+1);
          if(item.includes(unknownBuildValue))return unknownBuildValue;
          if(result.length+item.length+1>65_536)return fail('Expanded build argument exceeds 64 KiB');
          result+=(first?'':' ')+item;first=false;
        }
        return result;
      }
      if(fn[1]==='shell')return shell(await expand(fn[2]));
      // In a one-argument function all commas are literal.
      const args: string[] = [];
      for (const part of ['origin', 'lastword', 'abspath'].includes(fn[1]) ? [fn[2]] : parts)
        args.push(await expand(part));
      if(args.some(a=>a.includes(unknownBuildValue)))return unknownBuildValue;
      const [a='',b='',c='']=args;
      if(fn[1]==='wildcard') {
        const result:string[]=[];
        for(const pattern of words(a)) {
          const matches=await control.wildcard?.(pattern);
          if(matches===undefined)return fail('Cannot statically evaluate Make wildcard '+pattern);
          if(result.join(' ').length+matches.length>65_536)return fail('Expanded build argument exceeds 64 KiB');
          result.push(matches);
        }
        return result.filter(Boolean).join(' ');
      }
      if(['addprefix','addsuffix'].includes(fn[1])&&words(b).reduce((n,v)=>n+v.length+a.length+1,0)>65_536||fn[1]==='subst'&&a&&c.length+(c.split(a).length-1)*(b.length-a.length)>65_536||fn[1]==='patsubst'&&words(c).length*b.length+c.length>65_536)return fail('Expanded build argument exceeds 64 KiB');
      switch(fn[1]){
        case 'origin': {
          // D/F variants are defined even outside a recipe. The single-letter
          // variables are automatic only while expanding a target's recipe.
          if (/^[@%<?^+*][DF]$/.test(a) || Object.hasOwn(automatic, '@') && /^[@%<?^+*|]$/.test(a)) return 'automatic';
          const origin = variables.get(a)?.origin;
          if (origin === 'environment') control.environment(a);
          if ((!origin || origin === 'environment') &&
              (unmodeledMakeVariables.has(a) || /^(?:\.|(?:COMPILE|LINK|PREPROCESS|LEX|LINT|YACC)\.)/.test(a)))
            return fail(`Cannot statically evaluate Make origin of ${a}`);
          return origin === 'command' ? 'command line' : origin ?? 'undefined';
        }
        case 'lastword': return words(a).at(-1) ?? '';
        case 'abspath': {
          let paths = '';
          for (const path of words(a)) {
            if (!control.step()) return fail('Make path expansion limit');
            const absolute = control.absolute(path);
            if (absolute === undefined) return fail('Cannot resolve a drive-relative Make path');
            if (paths.length + absolute.length + (paths ? 1 : 0) > 65_536)
              return fail('Expanded build argument exceeds 64 KiB');
            paths += (paths ? ' ' : '') + absolute;
          }
          return paths;
        }
        case 'strip':return words(a).join(' ');
        case 'sort':return [...new Set(words(a))].sort().join(' ');
        case 'addprefix':return words(b).map(v=>a+v).join(' ');
        case 'addsuffix':return words(b).map(v=>v+a).join(' ');
        case 'subst':return a?c.split(a).join(b):c+b;
        case 'patsubst':return words(c).map(v=>{const stem=makePattern(a,v);return stem===undefined?v:b.replace('%',stem);}).join(' ');
        case 'filter':case 'filter-out': {
          const patterns=words(a),result:string[]=[];
          for(const value of words(b)){let matched=false;for(const pattern of patterns){if(!control.step())return fail('Build filter evaluation limit');if(makePattern(pattern,value)!==undefined){matched=true;break;}}
            if(matched===(fn[1]==='filter'))result.push(value);}
          return result.join(' ');
        }
        case 'dir':return words(a).map(v=>v.includes('/')?v.slice(0,v.lastIndexOf('/')+1):'./').join(' ');
        case 'notdir':return words(a).map(v=>v.slice(v.lastIndexOf('/')+1)).join(' ');
        case 'basename':return words(a).map(v=>v.lastIndexOf('.')>v.lastIndexOf('/')?v.slice(0,v.lastIndexOf('.')):v).join(' ');
        case 'suffix':return words(a).map(v=>v.lastIndexOf('.')>v.lastIndexOf('/')?v.slice(v.lastIndexOf('.')):'').filter(Boolean).join(' ');
        case 'words':return String(words(a).length);
        case 'word':return words(b)[Number(a)-1]??'';
        default:return fail(`Cannot statically evaluate Make function ${fn[1]}`);
      }
    }
    const substitution=/^([A-Za-z_]\w*):([^=]*)=([\s\S]*)$/.exec(body);
    if(substitution){const value=await reference(substitution[1]),from=await expand(substitution[2]),to=await expand(substitution[3]);
      if((value+from+to).includes(unknownBuildValue))return unknownBuildValue;
      let result='';for(const v of words(value)){
        const stem=makePattern(from,v),next=from.includes('%')?stem===undefined?v:to.replace('%',stem):v.endsWith(from)?v.slice(0,v.length-from.length)+to:v;
        if(result.length+next.length+1>65_536)return fail('Expanded build argument exceeds 64 KiB');result+=(result?' ':'')+next;
      }return result;}
    if(body.includes('$')){body=await expand(body);if(body.includes(unknownBuildValue))return unknownBuildValue;}
    if(!/^(?:[A-Za-z_][\w./-]*|\d+)$/.test(body)||seen.has(body))return fail(`Cannot statically evaluate ${body}`);
    const variable=variables.get(body);if(variable?.origin==='environment')control.environment(body);
    return !variable?'':variable.simple?variable.value:expandMake(variable.value,variables,automatic,control,new Set([...seen,body]),nesting+1);
  }
  async function shell(command:string):Promise<string>{
    if(command.includes(unknownBuildValue))return unknownBuildValue;
    // These exact read-only transforms occur in build metadata. Unknown pipelines stay unknown.
    const pipeline=command.split(/\s+\|\s+/);let value:string|undefined;
    for(let i=0;i<pipeline.length;i++){
      const argv=splitBuildWords(pipeline[i], 'posix', true);if(!argv?.length)return fail('Unresolved read-only shell expression');
      const [name,...args]=argv;
      if(i===0&&name==='cat'&&args.length===1)value=await control.read(args[0]);
      else if(i===0&&name==='basename'&&args.length===1)value=args[0].replace(/\/+$/,'').split('/').pop();
      else if(i===0&&name==='echo'&&!/[;&<>`]/.test(command))value=args.join(' ');
      else if(i===0&&name==='sed'&&args.length===2&&/^s\/\[(?:\\t|\t) \]\/\/?g$/.test(args[0])){value=await control.read(args[1]);value=value?.replace(/[\t ]/g,'');}
      else if(value!==undefined&&name==='tr'&&args.join(' ')==='[a-z] [A-Z]')value=value.toUpperCase();
      else if(value!==undefined&&name==='tr'&&args.join(' ')==='-d \\n')value=value.replace(/\r?\n/g,'');
      else return fail(`Cannot statically evaluate shell expression: ${command}`);
      if(value===undefined)return fail(`Read-only shell input unavailable: ${command}`);
    }
    return (value??'').replace(/[\r\n]+/g,' ').trimEnd();
  }
  let result='';
  for(let i=0;i<text.length;i++){
    if(text[i]!=='$'){result+=text[i];continue;}
    const next=text[++i];
    if(next==='$'){result+='$';continue;}
    if(next==='('||next==='{'){
      const close=next==='('?')':'}';let depth=1,start=i+1;
      while(depth&&++i<text.length){if(text[i]===next)depth++;else if(text[i]===close)depth--;}
      if(depth)return fail('Unclosed Make variable expression');
      result+=await reference(text.slice(start,i));
    }else if(next)result+=await reference(next);
    if(result.length>65_536)return fail('Expanded build argument exceeds 64 KiB');
  }
  return result.length>65_536?fail('Expanded build argument exceeds 64 KiB'):result;
}
