import path from 'node:path';
import { createHash } from 'node:crypto';
import { locationIn, tokenizeC } from './c-tokens';
import { integerCondition } from './preprocessor-context';

// GCC -g3 can record the actual order of macro changes even when the
// compiler is only available in a build container. Read only the ARM
// ELF32 relocatable format below. Never use a partial macro stream.
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Unsupported GCC macro information');
}
function stringAt(bytes:Buffer, at:number) {
  const end=bytes.indexOf(0,at);
  check(end>=at && end-at<=65536);
  return bytes.toString('utf8',at,end);
}
class Cursor {
  constructor(readonly data:Buffer,public at=0) {}
  byte() { return this.data.readUInt8(this.at++); }
  text() {
    const s=stringAt(this.data,this.at);
    this.at=this.data.indexOf(0,this.at)+1;
    return s;
  }
  leb() {
    let n=0;
    for(let scale=1;scale<=2**28;scale*=128) {
      const b=this.byte();
      n+=(b&127)*scale;
      if (b<128) return n;
    }
    throw Error('Invalid ULEB128');
  }
}

// File indices in a DWARF 2–4 line table are one-based. File 1 need
// not be the primary input when the assembler saw a header first.
function lineFile(data:Buffer,index:number) {
  const version=data.readUInt16LE(4);
  check(version>=2 && version<=4 && index>0 && index<=65536);
  const table=new Cursor(data.subarray(0,10+data.readUInt32LE(6)),version===4?14:13);
  const base=table.byte();
  check(base>0);
  table.at+=base-1;
  const dirs=[''];
  for(let next=table.text();next;next=table.text())dirs.push(next);
  for(let i=1;;i++) {
    const file=table.text();
    check(file);
    const dir=table.leb();
    if(i===index) {
      check(dir<dirs.length);
      return path.posix.join(dirs[dir],file);
    }
    table.leb();table.leb();
  }
}

function armSections(obj:Buffer) {
  check(obj.readUInt32LE(0)===0x464c457f && obj[4]===1 && obj[5]===1 &&
    obj.readUInt16LE(16)===1 && obj.readUInt16LE(18)===40 && obj.readUInt16LE(46)===40);
  const offset=obj.readUInt32LE(32), count=obj.readUInt16LE(48);
  check(count<=16384 && offset+40*count<=obj.length);
  const field=(i:number,n:number)=>obj.readUInt32LE(offset+40*i+n);
  const section=(i:number)=>{
    check(i>0 && i<count);
    const start=field(i,16),end=start+field(i,20);
    check(end<=obj.length);
    return obj.subarray(start,end);
  };
  const strings=section(obj.readUInt16LE(50));
  const name=(i:number)=>stringAt(strings,field(i,0));
  return {count,field,section,name};
}

// Release objects may lack DW_AT_producer. These two sections identify
// a compatible toolchain and ABI but cannot establish the missing flags.
export function releaseCompiler(obj:Buffer) {
  const {count,field,section,name}=armSections(obj);
  let compiler:Buffer|undefined,abi:Buffer|undefined;
  for(let i=1;i<count;i++) {
    const label=name(i);
    if(label==='.comment') {
      if(compiler || field(i,4)!==1 || field(i,20)>4096)return;
      compiler=section(i);
    } else if(label==='.ARM.attributes') {
      if(abi || field(i,4)!==0x70000003 || field(i,20)>4096)return;
      abi=section(i);
    } else if(label==='.debug_info' || label==='.debug_macro')return;
  }
  if(compiler && /^\0?GCC: [^\0]*\d+\.\d+[^\0]*\0$/.test(compiler.toString('ascii')) &&
      abi && abi[0]===65 && abi.readUInt32LE(1)===abi.length-1 && abi.toString('ascii',5,11)==='aeabi\0') {
    return createHash('sha256').update(compiler).update(abi).digest('hex');
  }
}

// Check a literal from the build files only against allocated, read-only
// string data. Debug text and unrelated partial strings are not evidence.
export function objectLiteral(obj:Buffer,prefix:string,newline:boolean) {
  const {count,field,section,name}=armSections(obj);
  const text=Buffer.from(prefix);
  let found:string|undefined,bytes=0;
  for(let i=1;i<count;i++) {
    // At -O0 GCC also emits literals into ordinary .rodata without SHF_STRINGS.
    const flags=field(i,8);
    if(field(i,4)!==1 || (flags&7)!==2 || !(flags&0x20) && !/^\.rodata(?:\.|$)/.test(name(i)))continue;
    const data=section(i);
    if((bytes+=data.length)>8*1024*1024)return;
    for(let start=0;start<data.length;) {
      const end=data.indexOf(0,start);
      if(end<0)return;
      if(data.subarray(start,start+text.length).equals(text)){
        if(end-start>text.length+128)return;
        // GCC may have folded printf("...\n") into puts("...").
        const stop=newline && data[end-1]===10 ? end-1 : end;
        const value=data.toString('utf8',start+text.length,stop);
        if(!/^[A-Za-z0-9_.+-]+$/.test(value) || found!==undefined && found!==value)return;
        found=value;
      }
      start=end+1;
    }
  }
  return found;
}

export type MacroSink=(line:number,definition:string,undef:boolean)=>void;

function macroEvents(obj:Buffer,source:string,apply:MacroSink,header?:{name:string;enter:()=>void;leave:()=>void}) {
  const {count,field,section,name}=armSections(obj);
  const rel=new Map<number,number>();
  let main=0,lines:Buffer|undefined;
  for(let i=1;i<count;i++) {
    const label=name(i);
    if(label==='.rel.debug_macro') {
      check(field(i,4)===9 && field(i,36)===8 && !rel.has(field(i,28)));
      rel.set(field(i,28),i);
    }
    if(label==='.debug_macro' && section(i)[2]===2) {check(!main);main=i;}
  }
  let depth=0,include=0,started=false,remaining=100000,characters=0;
  let inside=0,completed=false;
  const files=new Map<number,string>();
  function visit(id:number) {
    const cursor=new Cursor(section(id)), kind=cursor.data.readUInt16LE(0);
    check((kind===4 || kind===5) && cursor.data[2]===(id===main?2:0));
    cursor.at=3;
    const ri=rel.get(id);
    const reloc=ri?section(ri):undefined;
    let r=0;
    // Imported groups have the same section name. Resolve the reference
    // through its section symbol, never by physical section order.
    const reference=(expected:string)=>{
      check(ri && reloc && reloc.readUInt32LE(r)===cursor.at);
      const info=reloc.readUInt32LE(r+4), sym=field(ri,24), at=(info>>>8)*16;
      const symbols=section(sym);
      check((info&255)===2 && field(sym,4)===2 && field(sym,36)===16 &&
        (symbols[at+12]&15)===3 && symbols.readUInt32LE(at+4)===0);
      const target=symbols.readUInt16LE(at+14), addend=cursor.data.readUInt32LE(cursor.at);
      check(target<count && name(target)===expected);
      r+=8;cursor.at+=4;
      return {target,addend};
    };
    if(id===main){
      const {target,addend}=reference('.debug_line');
      check(!addend);
      lines=section(target);
    }
    while (--remaining>0) {
      const op=cursor.byte();
      if (!op) break;
      if (op===3) {
        check(id===main);
        const line=cursor.leb(),file=cursor.leb();
        if(!depth) {
          check(!started && !line && lines && path.posix.basename(lineFile(lines,file))===path.basename(source));
          started=true;
        } else if(header) {
          check(lines);
          if(!files.has(file)) files.set(file,lineFile(lines,file));
          if(files.get(file)===header.name) {
            check(!inside);
            inside=depth+1;
            header.enter();
          } else if(depth===inside) include=line;
        } else if(depth===1) include=line;
        depth++;
      } else if (op===4) {
        check(id===main && depth>0);
        if(depth===inside && header) { header.leave(); inside=0; completed=true; }
        depth--;
      } else if (op===7) {
        const {target,addend}=reference('.debug_macro');
        check(id===main && target!==main && !addend);
        visit(target);
      } else {
        check(op===1 || op===2 || op===5 || op===6);
        const line=cursor.leb();
        let macro:string;
        if(op<3) macro=cursor.text();
        else {
          const {target,addend}=reference('.debug_str');
          macro=stringAt(section(target),addend);
        }
        check((characters+=macro.length)<=8*1024*1024 && (!started || depth));
        const active=header ? inside : 1;
        apply(!active || depth<active?0:depth===active?line:include,macro,op===2 || op===6);
      }
    }
    check(remaining>0 && cursor.at===cursor.data.length && r===(reloc?.length??0));
  }
  check(main);
  visit(main);
  check(started && !depth && (!header || completed));
}

// Compare definitions before the first source file, including implicit
// builtins and per-file -D/-U changes. Never persist the macro text.
export function startupMacros(obj:Buffer,source:string,omit?:string) {
  try {
    const hash=createHash('sha256');
    let gcc=false,omitted=0;
    macroEvents(obj,source,(line,text,undef)=>{
      if (line) return;
      if (!undef && text===omit) { omitted++; return; }
      if (text.startsWith('__GNUC__ ')) gcc=true;
      hash.update(undef?'U':'D').update(text).update('\0');
    });
    if (gcc && (omit===undefined || omitted===1)) return hash.digest('hex');
  } catch { return undefined; }
}

// A replacement such as (A) || (B) is not one grouped operand.
function atomic(body:string) {
  if (/^[!-]?\s*\w+$/.test(body)) return true;
  if (!body.startsWith('(') || !/^[\w ()\t!<>=&|-]+$/.test(body)) return false;
  let depth=0;
  for(let i=0;i<body.length;i++) {
    if(body[i]==='(') depth++;
    if(body[i]===')' && --depth===0) return i===body.length-1;
  }
  return false;
}

// Resolve only simple source conditions. All changes inside nested headers
// take effect at the outer include, never before it or in a sibling unit.
export function objectConditions(obj:Buffer,source:string,text:string) {
  return recordedConditions(text,apply=>macroEvents(obj,source,apply));
}

export type MacroStream=(apply:MacroSink,enter:()=>void,leave:()=>void)=>void;
export function objectHeaderEvents(obj:Buffer,source:string,name:string):MacroStream {
  return (apply,enter,leave)=>macroEvents(obj,source,apply,{name,enter,leave});
}

export function recordedConditions(text:string,read:MacroStream,visit?:(conditions:[number,boolean][])=>void) {
  try {
    const env=new Map<string,{body:string}|undefined>();
    const result:[number,boolean][]=[];
    // These values are supplied by the preprocessor without a #define.
    for (const name of ['__LINE__','__FILE__','__FILE_NAME__','__BASE_FILE__','__INCLUDE_LEVEL__',
      '__COUNTER__','__DATE__','__TIME__','__TIMESTAMP__','__has_include','__has_include_next',
      '__has_attribute','__has_builtin','__has_c_attribute','__has_cpp_attribute']) env.set(name,undefined);
    const tokens=tokenizeC(text,locationIn(text,''),'only');
    let cursor=0,previous=0,visits=0;
    function advance(line:number) {
      check(line>=previous);
      previous=line;
      while(cursor<tokens.length && tokens[cursor].location.line+1<line) {
        const i=cursor++,token=tokens[i];
        if(token.text!=='#' || i && tokens[i-1].location.line===token.location.line)continue;
        let end=text.indexOf('\n',token.location.start);
        while(end>=0 && /\\\r?$/.test(text.slice(token.location.start,end)))end=text.indexOf('\n',end+1);
        while(cursor<tokens.length && (end<0 || tokens[cursor].location.start<end))cursor++;
        const kind=i+1<cursor?tokens[i+1].text:undefined;
        if(!kind)continue;
        check(kind!=='line' && !/^\d/.test(kind));
        check(kind!=='pragma' || !/^(?:push|pop)_macro$/.test(tokens[i+2]?.text));
        if(!/^(?:if|elif)(?:n?def)?$/.test(kind))continue;
        const expr=tokens.slice(i+2,cursor).map(t=>t.text).join(' ');
        if (!expr || expr.length>4096) continue;
        const condition=kind.endsWith('ndef')?'!defined('+expr+')':kind.endsWith('def')?'defined('+expr+')':expr;
        const value=integerCondition(condition,env,true);
        if(value!==undefined)result.push([token.location.line+1,value!==0n]);
      }
    }
    read((line,macro,undef)=>{
      advance(line);
      const m=/^([A-Za-z_]\w*)(.*)$/.exec(macro);
      check(m);
      if(undef)env.delete(m[1]);
      else {
        const body=m[2].trim();
        const simple=!m[2].startsWith('(') && atomic(body);
        env.set(m[1],{body:simple?body:''});
      }
    },()=>{check(++visits<=512);},()=>{
      // The compiler's macro environment survives exits. Only the position
      // within the selected header starts over on the next inclusion.
      check(visit && visits*text.length<=64*1024*1024);
      advance(Infinity);
      visit(result);
      result.length=0;
      cursor=previous=0;
    });
    check(env.has('__GNUC__'));
    if(!visits)advance(Infinity);
    return result;
  } catch { return undefined; }
}
