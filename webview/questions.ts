import './questions.css';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): { draft?: string } | undefined;
  setState(value: { draft: string }): void;
};
const api = acquireVsCodeApi();
const paths = {
  search:'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M16 16l5 5',
  edit:'M4 16L16 4l4 4L8 20l-5 1z M14 6l4 4',
  retry:'M4 10a8 8 0 1 1 1.5 7 M4 4v6h6',
  remove:'M6 6l12 12M18 6L6 18',
  recent:'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v6l4 2'
};
function icon(name: keyof typeof paths) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[name]); svg.append(path);
  return svg;
}
function el<T extends keyof HTMLElementTagNameMap>(tag:T, className:string, text='') {
  const element=document.createElement(tag);
  element.className=className; element.textContent=text;
  return element;
}
function action(name:keyof typeof paths, label:string, run:()=>void) {
  const b=el('button',name);
  b.type='button'; b.title=label; b.setAttribute('aria-label',label);
  b.append(icon(name)); b.onclick=run;
  return b;
}
const composer=el('div','composer');
const input=el('textarea','input');
input.rows=1; input.maxLength=512; input.spellcheck=false;
input.placeholder='코드에 대해 질문하세요';
input.setAttribute('aria-label','코드 질문');
input.title='Enter로 검색 · Shift+Enter로 줄바꿈';
input.value=api.getState()?.draft ?? '';
const submit=action('search','로컬 검색',()=>search(input.value));
let latest='';
const investigate=el('button','investigate','AI 조사');
investigate.title='입력한 질문 또는 현재 질문을 AI로 조사 · 전송 전 확인';
investigate.onclick=()=>search(input.value.trim() || latest,'investigate');
const current=el('section','current');
const recent=el('section','recent');
const label=el('div','label');
const list=el('div','history');
const feedback=el('div','feedback');
feedback.setAttribute('role','status');
composer.append(input,submit,investigate);
recent.append(label,list);
document.body.append(composer,current,recent,feedback);
let busy=false;
function changed() {
  api.setState({ draft:input.value });
  submit.disabled=busy || !input.value.trim();
  investigate.disabled=busy || !(input.value.trim() || latest);
  if (!busy) feedback.textContent='';
}
function search(value:string,type:'search'|'investigate'='search') {
  const text=value.trim();
  if (!text || busy) return;
  busy=true; changed();
  feedback.textContent=type==='investigate'?'AI 조사 준비 및 진행 중…':'코드에서 찾는 중…';
  api.postMessage({type,text});
}
function edit(question:string) {
  input.value=question; changed(); input.focus(); input.select();
}
function row(question:string, selected:boolean) {
  const item=el('div','row');
  const text=el('button','text',question);
  text.title=question; text.onclick=()=>edit(question);
  item.append(text);
  if (selected) item.append(action('edit','질문 수정',()=>edit(question)));
  item.append(action('retry','다시 검색',()=>search(question)));
  if (!selected) item.append(action('remove','이력에서 삭제',()=>api.postMessage({type:'remove',text:question})));
  return item;
}
input.oninput=changed;
input.onkeydown=e=>{
  if (e.key!=='Enter' || e.shiftKey || e.isComposing || e.keyCode===229) return;
  e.preventDefault(); search(input.value);
};
window.addEventListener('message',event=>{
  const m=event.data;
  if (m.type==='focus') input.focus();
  if (m.type==='finished') {
    busy=false;
    if (m.ok && input.value.trim()===m.text) input.value='';
    changed();
    if (!m.ok) feedback.textContent='검색을 완료하지 못했습니다. 저장과 인덱스 상태를 확인하세요.';
  }
  if (m.type!=='questions') return;
  const [question,...older]:string[]=m.questions;
  latest=question || '';
  investigate.disabled=busy || !(input.value.trim() || latest);
  const heading=el('div','label', '현재 질문');
  if (question) heading.append(el('span',m.active?'active':'saved',m.active?'결과 표시 중':'저장됨'));
  current.replaceChildren(heading,question?row(question,true):el('div','empty','아직 검색한 질문이 없습니다.'));
  recent.hidden=!older.length;
  label.replaceChildren(icon('recent'),'이전 질문',el('span','count',String(older.length)));
  list.replaceChildren(...older.map(q=>row(q,false)));
});
changed();
api.postMessage({type:'ready'});
