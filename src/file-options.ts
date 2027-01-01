import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { objectLiteral, startupMacros } from './object-conditions';

// A compiler diagnostic is a lookup key, never a path to open. Only try
// a unique directory under the observed cwd from the fresh dependency set.
export function missingInclude(root:string,cwd:string,inputs:string[],error:string) {
  const name=/fatal error: ([\w.+/-]+\.h): No such file or directory/.exec(error)?.[1];
  if(!name || name.split('/').some(part=>!part || part==='.' || part==='..'))return;
  const files=[...new Set(inputs.filter(f=>f===name || f.endsWith('/'+name)))];
  if(files.length!==1)return;
  const dir=path.relative(cwd,path.join(root,files[0].slice(0,-name.length)));
  if(/^[\w.][\w./+-]*$/.test(dir) && !dir.startsWith('..'))return '-I'+dir;
}

// Read the default Make input and its explicit local includes. Do not scan
// neighbouring .mk files or execute Make expressions to discover options.
function makeLines(root:string,cwd:string,time:number) {
  const entry=['GNUmakefile','makefile','Makefile'].find(n=>existsSync(path.join(cwd,n)));
  if(!entry)return [];
  const lines:{line:string;depth:number}[]=[],dirs=new Map<string,string>(),seen=new Set<string>();
  let bytes=0;
  function read(file:string) {
    if(!file.startsWith(root+path.sep) || seen.has(file) || !existsSync(file))return;
    if(realpathSync(file)!==path.join(realpathSync(root),path.relative(root,file)))return;
    const info=statSync(file);
    if(!info.isFile() || info.mtimeMs>time)return;
    if(seen.size>=32 || (bytes+=info.size)>1024*1024)throw Error('Make input limit');
    seen.add(file);
    let depth=0;
    for(const raw of readFileSync(file,'utf8').replace(/\\\r?\n/g,' ').split(/\r?\n/)) {
      const line=raw.split('#',1)[0].trimEnd();
      if(!line)continue;
      if(/^ *if(?:n?def|n?eq)\b/.test(line))depth++;
      if(/^ *endif\b/.test(line))depth--;
      // A literal value can be corroborated by the object, but membership
      // of a conditional target or an included file cannot.
      lines.push({line,depth});
      if(depth)continue;
      const set=/^ *([\w.-]+)\s*:?=\s*([\w./+-]{1,4096})$/.exec(line);
      if(set)dirs.set(set[1],set[2]);
      const inc=/^ *-?include\s+(\S+)$/.exec(line);
      if(!inc)continue;
      const name=inc[1].replace(/^\$\(([\w.-]+)\)/,(match,key)=>dirs.get(key)??match);
      if(/^[\w./+-]{1,4096}$/.test(name))read(path.resolve(cwd,name));
    }
  }
  read(path.join(cwd,entry));
  return lines;
}

// Any explicit target flags must be accounted for, even when recovering
// just an include directory or reusing peers. A proposed string also has
// to reach a target-specific variable used by a C compile recipe.
export function agreesWithMake(root:string,cwd:string,object:string,time:number,source:string,argv:string[],flag?:string) {
  const lines=makeLines(root,cwd,time),target=path.relative(cwd,path.join(root,object));
  const definitions=new Set<string>(),sources=new Set<string>(),targets=new Map<string,string>();
  const assignments:{target:string;name:string;words:string[];depth:number}[]=[];
  for(const {line,depth} of lines) {
    const set=/^ *(?:(\S+?):\s*)?([\w.-]+)\s*[:+]?=\s*(.*)$/.exec(line);
    if(!set)continue;
    const [,to,name,value]=set,words=value.split(/\s+/);
    if(to) { assignments.push({target:to,name,words,depth}); continue; }
    if(value===flag)definitions.add('$('+name+')');
    if(depth)continue;
    if(words.includes(path.basename(source)))sources.add(name);
    const list=/^\$\(([\w.-]+):%\.c=(\$\([\w.-]+\)\/)%\.o\)$/.exec(value);
    if(list && sources.has(list[1]) && path.basename(target)===path.basename(source,'.c')+'.o') {
      targets.set('$('+name+')',list[2]+'%.o');
    }
  }
  const matching=assignments.filter(a=>a.target===target || targets.has(a.target));
  if(!matching.length)return !flag;
  if(matching.length!==1 || matching[0].depth)return false;
  const [a]=matching,extra=a.words.filter(w=>!argv.includes(w));
  if(!flag)return !extra.length;
  if(extra.length!==1 || extra[0]!==flag && !definitions.has(extra[0]))return false;
  const pattern=targets.get(a.target)??path.join(path.dirname(target),'%.o');
  let rule=false;
  for(const {line} of lines) {
    if(!line.startsWith('\t')) {
      const to=line.trimStart().split(':',1)[0];
      rule=to===target || to===pattern;
    } else if(rule && /(?:^|\s)-c\s/.test(line) && line.includes('$('+a.name+')'))return true;
  }
  return false;
}

// Limit matches to the primary source. The same text in a header cannot
// confirm that the candidate expanded where the identifier was seen.
type Gap={hit:RegExpExecArray;line:number};
export function primaryStrings(output:string,source:string,expansion?:{text:string;line:number}) {
  let primary=false,line=0,gap:Gap|undefined;
  let expanded=false;
  for(let offset=0;offset<output.length;) {
    const end=output.indexOf('\n',offset);
    if(end<0)throw Error('Incomplete preprocessing output');
    const text=output.slice(offset,end);
    offset=end+1;
    if(text.startsWith('# ')) {
      const mark=/^# (\d+) "([^"]+)"/.exec(text);
      primary=mark?.[2]===source;
      line=Number(mark?.[1])-1;
      continue;
    }
    line++;
    if(!primary || !text.includes('"'))continue;
    for(const hit of text.matchAll(/"([\w .:+/-]{4,80})"\s+([A-Za-z_]\w{0,99})\s+"(\\n)?"/g)) {
      if(gap)throw Error('Ambiguous string macro');
      gap={hit,line};
    }
    if(expansion && line===expansion.line && text.includes(expansion.text))expanded=true;
  }
  return {gap,expanded};
}

// Do not turn a definition supplied by the C source into a command-line
// switch. Debug builds must account for the entire startup macro stream.
export function stringDefine(root:string,cwd:string,object:string,time:number,gap:Gap,inputs:string[],argv:string[],peerMacros?:string) {
  const [,prefix,name]=gap.hit,source=inputs[0];
  const file=path.join(root,object);
  if(statSync(file).size>8*1024*1024)return;
  const obj=readFileSync(file),value=objectLiteral(obj,prefix,!!gap.hit[3]);
  if(!value || peerMacros && startupMacros(obj,source,name+' "'+value+'"')!==peerMacros)return;
  if(!agreesWithMake(root,cwd,object,time,source,argv,'-D'+name+'=\\"'+value+'\\"'))return;
  const directive=new RegExp('^[ \\t]*#[ \\t]*(?:define|undef)\\s+'+name+'\\b','m');
  let bytes=0;
  for(const input of new Set(inputs)) {
    const src=path.join(root,input);
    if((bytes+=statSync(src).size)>8*1024*1024 || directive.test(readFileSync(src,'utf8')))return;
  }
  return {flag:'-D'+name+'="'+value+'"',expanded:{text:'"'+prefix+'" "'+value+'"',line:gap.line}};
}
