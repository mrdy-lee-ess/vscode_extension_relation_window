import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { objectLiteral } from './object-conditions';

// A compiler diagnostic is a lookup key, never a path to open. Only try
// a unique directory under the observed cwd from the fresh dependency set.
export function missingInclude(root:string,cwd:string,inputs:string[],error:string) {
  const name=/fatal error: ([\w.+/-]+\.h): No such file or directory/.exec(error)?.[1];
  if(!name || name.split('/').some(part=>!part || part==='.' || part==='..'))return;
  const files=inputs.filter(f=>f===name || f.endsWith('/'+name));
  if(files.length!==1)return;
  const dir=path.relative(cwd,path.join(root,files[0].slice(0,-name.length)));
  if(/^[\w.][\w./+-]*$/.test(dir) && !dir.startsWith('..'))return '-I'+dir;
}

// Inspect literal Make flags along the working directory's ancestry. No
// expression expansion, recursive traversal or execution of build scripts.
function declared(root:string,cwd:string,time:number,flag:string) {
  let bytes=0,entries=0;
  for(let dir=cwd;dir===root || dir.startsWith(root+path.sep);dir=path.dirname(dir)) {
    for(const ent of readdirSync(dir,{withFileTypes:true})) {
      if(++entries>4096)return false;
      if(!ent.isFile() || !/^(?:(?:GNUmakefile|[Mm]akefile)(?:\..+)?|.+\.mk)$/.test(ent.name))continue;
      const file=path.join(dir,ent.name), info=statSync(file);
      if(info.mtimeMs>time)continue;
      if((bytes+=info.size)>1024*1024)return false;
      for(const line of readFileSync(file,'utf8').split(/\r?\n/)) {
        if(!/^ *[\w.-]+[ \t]*[:?+]?=/.test(line))continue;
        const code=line.split('#',1)[0], at=code.indexOf(flag);
        if(at>0 && /[\s=]/.test(code[at-1]) && /\s/.test(code[at+flag.length]??' '))return true;
      }
    }
    if(dir===root)break;
  }
  return false;
}

// Limit matches to the primary source. The same text in a header cannot
// confirm that the candidate expanded where the identifier was seen.
export function primaryStrings(output:string,source:string,expansion?:string) {
  let primary=false, gap:RegExpExecArray|undefined;
  let expanded=false;
  for(let offset=0;offset<output.length;) {
    const end=output.indexOf('\n',offset);
    if(end<0)throw Error('Incomplete preprocessing output');
    const text=output.slice(offset,end);
    offset=end+1;
    if(text.startsWith('# ')) {
      primary=/^# \d+ "([^"]+)"/.exec(text)?.[1]===source;
      continue;
    }
    if(!primary || !text.includes('"'))continue;
    for(const hit of text.matchAll(/"([\w .:+/-]{4,80})"\s+([A-Za-z_]\w{0,99})\s+"(\\n)?"/g)) {
      if(gap)throw Error('Ambiguous string macro');
      gap=hit;
    }
    if(expansion && text.includes(expansion))expanded=true;
  }
  return {gap,expanded};
}

// Only consider a string when both the object and a literal -D in a
// nearby Make input agree. Never persist arbitrary object strings.
export function stringDefine(root:string,cwd:string,object:string,time:number,gap:RegExpExecArray) {
  const [,prefix,name]=gap;
  const file=path.join(root,object);
  if(statSync(file).size>8*1024*1024)return;
  const value=objectLiteral(readFileSync(file),prefix);
  if(!value || !declared(root,cwd,time,'-D'+name+'=\\"'+value+'\\"'))return;
  return {flag:'-D'+name+'="'+value+'"',expanded:'"'+prefix+'" "'+value+'"'};
}
