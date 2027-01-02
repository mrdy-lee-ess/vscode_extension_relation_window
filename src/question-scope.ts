// A path at the start of a question is a filter on indexed workspace URIs.
// Never open a model- or user-supplied path. Invalid filters match no files.
export function questionScope(text:string): {text:string;folder?:string;invalid?:boolean} {
  // Prefer an explicit delimiter over 에서 embedded in the directory name.
  const explicit=/^(.+?)\s+에서\s*[:：,]?\s*/.exec(text) ??
    /^(.+?)에서(?:\s+|[:：,]\s*)/.exec(text);
  const prefix=explicit ?? /^(.+?)에서/.exec(text);
  if (!prefix || !/[\\/]/.test(prefix[1])) return {text};
  const relative=prefix[1].trim().replaceAll('\\','/').replace(/^(?:\.\/|\/)/,'').replace(/\/$/,'');
  if ((!explicit && text.slice(prefix[0].length).includes('에서')) || !validParts(relative.split('/')))
    return {text:'',folder:'//',invalid:true};
  return {text:text.slice(prefix[0].length),folder:'/'+relative+'/'};
}

function validParts(parts:string[]) {
  return parts.every(part=>part && part!=='.' && part!=='..' && /^[\p{L}\p{M}\p{N}_. -]+$/u.test(part));
}

export function inQuestionFolder(folder?:string,roots:string[]=['file:///']) {
  if (!folder) return (_uri:string)=>true;
  const parts=folder.slice(1,-1).split('/');
  if (!validParts(parts))
    return (_uri:string)=>false;
  const relative=parts.map(encodeURIComponent).join('/')+'/';
  const prefixes=roots.map(root=>root.replace(/\/?$/,'/')+relative);
  return (uri:string)=>prefixes.some(prefix=>uri.startsWith(prefix));
}
