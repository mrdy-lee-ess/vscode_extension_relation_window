import type { ContextFlow, FlowNode } from '../src/context-flow';
import type { Access, GraphNode, Kind } from '../src/model';
import { locationKey } from '../src/model';
import { describeLimit } from '../src/analysis-notices';
import type { SymbolSearchResult, ViewState } from '../src/view-state';
import { nodePreviewId, canExpandNode, canPreviewSite, isCallSite } from '../src/view-state';
import type { Diagnostics } from '../src/diagnostics';
import type { SlotSummary } from '../src/relation-slots';
import { copilotWaitMessage } from '../src/diagnostics';
import { highlightC } from '../src/syntax';
import { createDiagnostics } from './diagnostics';
import { createLocalProgress } from './local-progress';
import { createCallbackActions } from './callback-actions';
import { createContextGit } from './context-git';
import { createIdleMascot } from './idle-mascot';
import { createSalguGuide } from './salgu-guide';
declare const __EXTENSION_VERSION__: string;
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const api = acquireVsCodeApi();
const send = (type: string, rest = {}) => api.postMessage({ type, ...rest });
const app = document.getElementById('app')!;
const contextOnly = document.body.dataset.view === 'context';
const diagnostics = contextOnly ? undefined : createDiagnostics(__EXTENSION_VERSION__, () => send('diagnostics'),
  () => send('reportIssue'), () => send('selectBuildConfiguration'), () => send('reviewExclusions'), () => send('indexPartial'));
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
}
function button(text: string, action: (event: MouseEvent) => void, title = text) {
  const node = el('button', '', text); node.type = 'button'; node.title = title; node.onclick = action; return node;
}
const toolbar = el('header', 'toolbar');
const panes = el('main', 'panes');
const context = el('section', 'context pane');
const relation = el('section', 'relation pane');
const graph = el('div', 'graph');
const dragThresholdPx = 6;
let functionPress: { id: number; x: number; y: number } | undefined;
// Expansion can move/recreate nodes between clicks; keep the first click's source target.
let firstClickId: string | undefined;
graph.addEventListener('click', event => {
  const press = functionPress;
  functionPress = undefined;
  if (event.detail !== 1) return;
  const title = (event.target as HTMLElement).closest<HTMLElement>('.node-title');
  firstClickId = title?.dataset.preview;
  if (press && title?.dataset.kind === 'function') mascot?.restart();
}, true);
graph.addEventListener('dblclick', event => {
  if (firstClickId) { event.preventDefault(); send('open', { id: firstClickId }); }
});
const graphHeader = el('div', 'pane-heading');
const graphSummary = el('div', 'relation-summary');
const journey = el('nav', 'journey');
journey.setAttribute('aria-label', 'Call journey');
journey.hidden = true;
const trail = el('div', 'journey-trail');
journey.append(el('span', 'journey-label', 'Journey'), trail);
const candidates = el('div', 'candidates');
const footer = el('footer');
const shortcuts = el('span', 'footer-shortcuts muted');
for (const [key, action] of [['Backspace', 'Undo'], ['Space', 'Details'], ['→', 'Expand'], ['←', 'Collapse'], ['Shift+→', 'Levels'], ['Enter', 'Open source']]) {
  shortcuts.append(el('kbd', '', key), ` ${action} `);
}
const buildPanel = el('dialog', 'build-panel');
buildPanel.setAttribute('aria-label', 'Build configuration');
const buildHeading = el('div', 'diagnostics-heading');
buildHeading.append(el('strong', '', 'Build configuration'), button('Close', () => buildPanel.close()));
const buildBody = el('div');
buildPanel.append(buildHeading, buildBody);
if (!contextOnly) document.body.append(buildPanel);
let buildSignature = '';
function renderBuild(state: ViewState) {
  const maps = state.linkMaps, config = state.buildStatus;
  const active = maps?.files.find(file => file.uri === maps.active);
  const compiler = config?.selected && config.resolved + config.unresolved > 0;
  let label = 'None';
  if (maps?.scanning) label = 'Scanning…';
  else if (active) label = active.path.split(/[\\/]/).pop()!;
  else if (maps && maps.mode !== 'auto' && maps.mode !== 'off') label = 'MAP unavailable';
  else if (maps?.mode !== 'off' && maps?.files.some(file => file.valid)) label = 'Choose MAP';
  else if (config?.state === 'discovering') label = 'Checking…';
  else if (config?.state === 'error' || (config?.selected && !compiler)) label = 'Failed';
  else if (compiler) label = config.state === 'partial' ? 'Partial' : config.label;
  const control = button(`Build · ${label}`, () => buildPanel.showModal(), 'Inspect build evidence and choose a configuration');
  control.className = 'build-button';
  control.setAttribute('aria-haspopup', 'dialog');
  footer.append(control);
  const signature = JSON.stringify([maps, config, state.buildMatch, state.skipInactive]);
  if (signature === buildSignature) return;
  buildSignature = signature;
  const select = (value: string) => send('selectLinkMap', { value });
  const summary = active ? `${maps?.mode === 'auto' ? 'Auto-selected' : 'Selected'} · ${label}` :
    maps?.scanning ? 'Looking for linker maps…' : maps?.message ?? 'No MAP selected.';
  buildBody.replaceChildren(el('div', 'build-summary', summary));
  if (config?.navigation && !config.script) buildBody.append(el('div','muted',config.navigation));
  const inputActions = el('div', 'build-actions');
  if (config?.script) {
    const script = config.script;
    const count = script.arguments === 0 ? 'Default arguments' : script.arguments + (script.arguments === 1 ? ' argument' : ' arguments');
    const section = el('div', 'build-compiler');
    inputActions.append(button('Edit script arguments…', () => { buildPanel.close(); send('editBuildScriptArguments'); }));
    section.append(el('strong', '', script.name + ' · ' + count),
      el('div', 'muted', config.navigation ?? (script.matched ? 'Using verified inputs for this command.' :
        'Using workspace files. No matching build inputs applied.')));
    buildBody.append(section);
  }
  inputActions.append(button('Show observed inputs', () => { buildPanel.close(); send('showBuildInputs'); }, 'Show selected command and observed inputs'),
    button('Manage Build Index…', () => { buildPanel.close(); send('manageBuildIndex'); },
    'Inspect included files and resolve blocked headers'));
  buildBody.append(inputActions);
  if (active && maps) {
    const verification = maps.verifying ? 'Checking source and dependency files…' :
      (maps.linkedSources === undefined ? undefined :
        `${maps.linkedSources} verified sources · ${maps.linkedSymbols} linked symbols`);
    if (verification) buildBody.append(el('div', 'build-evidence', verification));
    if (maps.compiledSources !== undefined) buildBody.append(el('div', 'build-evidence',
      `${maps.compiledSources} compiled C files · ${maps.includedHeaders} included headers (.d)`));
    if (maps.verificationIssue) buildBody.append(el('div', 'muted', maps.verificationIssue));
  }
  if (state.buildMatch) buildBody.append(el('div', 'build-evidence', state.buildMatch));
  buildBody.append(el('p', 'muted', 'A GNU ld MAP and matching .d files identify build inputs. Only linked code resolves duplicate definitions. They do not supply compiler settings.'));
  const actions = el('div', 'build-actions');
  actions.append(button('Browse MAP…', () => select('browse')), button('Rescan', () => send('rescanLinkMaps')));
  if (maps?.mode !== 'auto') actions.append(button('Use automatic selection', () => select('auto')));
  if (maps?.mode !== 'off') actions.append(button('Disable MAP', () => select('off')));
  buildBody.append(actions);
  for (const file of maps?.files ?? []) {
    const row = el('div', 'build-entry'), name = el('div');
    name.append(el('div', '', file.path), el('div', 'muted', file.detail));
    row.append(name);
    if (file === active) row.append(el('strong', 'build-active', 'Active'));
    else if (file.valid) row.append(button('Apply', () => select(file.uri), `Apply ${file.path}`));
    buildBody.append(row);
  }
  const details = el('div', 'build-compiler');
  details.append(el('strong', '', 'Compiler settings (optional)'));
  const result = config?.selected && config.state !== 'discovering' ? !compiler
    ? 'No compile commands found. Choose a current compile_commands.json or saved Make output.'
    : `${config.resolved + config.unresolved} extracted · ${config.usable ?? config.resolved} usable · ${config.state}` : '';
  const name = !config?.selected && (config?.navigation || config?.script) ? 'Compiler conditions are not applied. Check the selected command and build inputs.'
    : config && !config.selected && (config.state === 'ready' || config.state === 'partial')
    ? `No compiler settings selected · ${config.candidates} entries found${config.state === 'partial' ? ' · Discovery incomplete' : ''}` : config?.label;
  details.append(el('div', '', name ?? 'Checking compiler settings…'));
  if (result) details.append(el('div', 'muted', result));
  if (config?.reason) details.append(el('div', 'build-evidence', config.reason));
  if (!state.skipInactive) details.append(el('div', '', 'Enable Skip inactive branches to use compiler conditions.'));
  details.append(button('Choose compiler settings…', () => { buildPanel.close(); send('selectBuildConfiguration'); },
    'Select a Makefile, script, compile_commands.json or saved Make output (.log, .txt)'));
  buildBody.append(details);
}
const local = createLocalProgress(send);
const localProgress = local.element;
const renderLocal = local.update;
const copilotProgress = el('div', 'copilot-progress'); copilotProgress.hidden = true;
function renderCopilot(ai: Diagnostics['copilot']) {
  copilotProgress.hidden = !ai;
  copilotProgress.replaceChildren();
  if (!ai) return;
  const provider=ai.provider ?? 'Copilot';
  if(ai.model)copilotProgress.append(el('span','muted',`Model: ${ai.model}`));
  if(ai.manualReview)copilotProgress.append(el('span','warning',`User confirmations: ${ai.manualReview} need review`));
  if(ai.manualInactive)copilotProgress.append(el('span','muted',`User confirmations: ${ai.manualInactive} inactive`));
  const stop = () => copilotProgress.append(button('Stop analysis', () => send('copilotStop'), `Stop ${provider} analysis and keep completed results`));
  if (ai.state === 'waiting-for-saved-index') {
    copilotProgress.append(el('span', '', `${provider} paused: ${copilotWaitMessage(ai.waitReason)}`));
    copilotProgress.title = 'Current callback counts are unavailable while the saved index is not ready. This is not a model response wait.';
    if (ai.automatic) stop();
    return;
  }
  const total = ai.total ?? 0, completed = ai.completed ?? 0;
  const ready = ai.state === 'ready';
  const state = ready ? total ? 'All detected sites processed' : ai.excluded ? 'No callback sites in AI scope' : 'No unresolved callback sites detected' : ai.state.replaceAll('-', ' ');
  copilotProgress.append(el('span', '', `${provider}: ${state} · ${completed}/${total} processed · Remaining: ${ai.remaining} · Failed: ${ai.failures}`));
  if(ai.error)copilotProgress.append(el('span','warning',ai.error));
  if (ai.excluded) copilotProgress.append(el('span', 'muted', `Excluded by path: ${ai.excluded}`));
  if (total) copilotProgress.append(el('span', 'muted', `Candidates: ${ai.candidates} · No candidate in supplied context: ${ai.notFound} · Context limited: ${ai.contextLimited}`));
  copilotProgress.title = 'Coverage of detected callback sites in the current saved index. Failed sites remain pending. Processing every site does not prove every runtime target was found.';
  if (ready && !total && ai.excluded) copilotProgress.title = 'Callback sites exist outside the AI scope. Check Include and Exclude. No AI requests were sent.';
  if (ai.state === 'analyzing' || ai.automatic) stop();
}
const divider = el('div', 'divider'); divider.tabIndex = 0;
divider.setAttribute('role', 'separator'); divider.setAttribute('aria-label', 'Context width'); divider.setAttribute('aria-orientation', 'vertical');
let split = 42;
function resize(value: number) { split = Math.max(20, Math.min(75, value)); panes.style.setProperty('--split', `${split}%`); divider.setAttribute('aria-valuenow', String(Math.round(split))); }
resize(split);
divider.onpointerdown = event => { divider.setPointerCapture(event.pointerId); };
divider.onpointermove = event => { if (divider.hasPointerCapture(event.pointerId)) resize((event.clientX - panes.getBoundingClientRect().left) / panes.clientWidth * 100); };
divider.onpointerup = event => divider.releasePointerCapture(event.pointerId);
divider.onkeydown = event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); resize(split + (event.key === 'ArrowLeft' ? -3 : 3)); } };
const evidence = el('nav', 'answer-evidence');
evidence.setAttribute('aria-label', 'Answer evidence');
evidence.hidden = true;
relation.append(graphHeader, evidence, candidates, graph);
const salgu = contextOnly ? undefined : createSalguGuide(send);
graphHeader.append(el('strong', '', 'Relation'), graphSummary, journey);
if (salgu) graphHeader.append(salgu.trigger);
const mascot = contextOnly ? undefined : createIdleMascot(relation, salgu?.open);
panes.append(context, divider, relation);
if (contextOnly) app.append(context); else app.append(toolbar, panes, footer);
let signature: string | undefined = '', previewSignature: string | undefined = '';
let rootKey: string | undefined;
let canGoBack = false;
let currentDirection: ViewState['callGraphDirection'] | undefined;
let panX = 0, panY = 0;
let initialScroll: { left: number; top: number } | undefined;
function positionGraph() {
  const canvas = graph.firstElementChild as HTMLElement | null;
  if (canvas) canvas.style.transform = `translate(${panX}px, ${panY}px)`;
}
function graphRootTitle() {
  return graph.querySelector<HTMLButtonElement>(':scope > .branch > .node > .node-title');
}
function resetGraphPosition() {
  panX = panY = 0; positionGraph(); graph.scrollLeft = graph.scrollTop = 0;
  const root = graphRootTitle();
  initialScroll = undefined;
  if (root?.dataset.kind !== 'function') return;
  root.parentElement!.scrollIntoView({ block: 'center', inline: 'nearest' });
  initialScroll = { left: graph.scrollLeft, top: graph.scrollTop };
}
const icons: Record<Kind, string> = { function: 'ƒ', variable: 'v', type: 'T', macro: '#', unknown: '?' };
const kindNames: Record<Kind, string> = { function: 'Function', variable: 'Variable', type: 'Type', macro: 'Macro', unknown: 'Unknown' };
const accessNames: Record<Access, string> = { read: 'R · Read', write: 'W · Write', readwrite: 'RW · Read/write', address: '& · Address passed' };
function accessBadge(access: Access, compact = false) {
  const badge = el('span', 'access-badge', compact ? accessNames[access].split(' · ')[0] : accessNames[access]);
  badge.dataset.access = access;
  return badge;
}
function kindLabel(node: GraphNode) {
  if (node.containerName) return `Member of ${node.containerName}`;
  return node.kind === 'function' && node.definition !== undefined
    ? `Function ${node.definition ? 'definition' : 'declaration'}` : kindNames[node.kind];
}
function icon(node: Pick<GraphNode, 'kind' | 'definition'>) {
  const i = el('span', 'symbol-icon', icons[node.kind]); i.dataset.kind = node.kind; i.setAttribute('aria-hidden', 'true');
  if (node.kind === 'function' && node.definition !== undefined) {
    i.dataset.form = node.definition ? 'definition' : 'declaration';
  }
  return i;
}
function filename(uri: string) { return decodeURIComponent(uri.split('/').pop() ?? uri); }
const popup = el('div', 'node-details'); popup.hidden = true;
popup.setAttribute('role', 'dialog'); popup.setAttribute('aria-label', 'Symbol details'); popup.id = 'symbol-details';
app.append(popup);
let popupAnchor: HTMLButtonElement | undefined;
let popupScrollLeft = 0, popupScrollTop = 0;
let popupKey: string | undefined;
const sitePreview = el('div', 'site-preview');
sitePreview.setAttribute('role', 'region');
let siteRequest = 0;
let sourceRevision: number | undefined;
let previewId: string | undefined;
function requestSite(id: string) {
  previewId = id;
  sitePreview.replaceChildren(el('span', 'site-status', 'Loading source…'));
  send('requestCallSite', { requestId: ++siteRequest, rootId: rootKey, key: popupKey, id });
}
function showSitePreview(requestId: number, preview?: { firstLine: number; line: number; column: number; text: string }) {
  if (requestId !== siteRequest || popup.hidden || !sitePreview.isConnected) return;
  if (!preview) {
    sitePreview.replaceChildren(el('span', 'site-status', 'Source unavailable'));
    return;
  }
  const lines = highlightC(preview.text);
  sitePreview.replaceChildren();
  lines.forEach((tokens, i) => {
    const number = preview.firstLine + i, line = el('div', 'site-line');
    const call = number === preview.line;
    line.classList.toggle('call-line', call);
    line.append(el('span', 'site-number', String(number + 1)));
    let column = 0;
    for (const token of tokens) {
      const span = el('span', `syntax-${token.kind}`, token.text);
      if (call && column === preview.column) span.classList.add('call-token');
      line.append(span);
      column += token.text.length;
    }
    sitePreview.append(line);
  });
  const token = sitePreview.querySelector<HTMLElement>('.call-token');
  sitePreview.scrollLeft = token && token.offsetLeft + token.offsetWidth > sitePreview.clientWidth
    ? token.offsetLeft - sitePreview.clientWidth / 3 : 0;
}
let clickedDetails = false;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
let restoringFocus = false;
function hideDetails(restoreFocus = false) {
  if(!restoreFocus&&popup.querySelector('.callback-actions[data-active="true"]'))return;
  clearTimeout(hoverTimer); clearTimeout(closeTimer); popup.hidden = true; popupKey = undefined; clickedDetails = false;
  siteRequest++; previewId = undefined;
  for(const element of Array.from(popup.querySelectorAll<HTMLElement>('.callback-actions')))element.dataset.active='false';
  popupAnchor?.setAttribute('aria-expanded', 'false');
  if (restoreFocus && popupAnchor?.isConnected) { restoringFocus = true; popupAnchor.focus(); restoringFocus = false; }
}
function scheduleClose() {
  clearTimeout(hoverTimer); clearTimeout(closeTimer);
  if (clickedDetails) return;
  closeTimer = setTimeout(() => { if (!popup.contains(document.activeElement)) hideDetails(); }, 180);
}
function scheduleHover(node: GraphNode, anchor: HTMLButtonElement) {
  clearTimeout(hoverTimer); clearTimeout(closeTimer);
  if (clickedDetails || !searchPopup.hidden || graph.classList.contains('panning') || !options.hidden) return;
  if (popupKey === node.key && !popup.hidden) return;
  hideDetails();
  hoverTimer = setTimeout(() => {
    if (anchor.isConnected && anchor.matches(':hover')) showDetails(node, anchor);
  }, 500);
}
function condition(text: string) {
  const line = el('div', 'condition');
  highlightC(text).forEach((tokens, index) => {
    if (index) line.append(document.createTextNode('\n'));
    for (const token of tokens) line.append(el('span', `syntax-${token.kind}`, token.text));
  });
  return line;
}
popup.onmouseenter = () => clearTimeout(closeTimer);
popup.onmouseleave = scheduleClose;
popup.addEventListener('focusout', event => { if (!popup.contains(event.relatedTarget as Node) && event.relatedTarget !== popupAnchor) hideDetails(); });
const options = el('div', 'context-menu'); options.hidden = true;
options.tabIndex = -1;
options.setAttribute('role', 'menu'); options.setAttribute('aria-label', 'Relation options'); app.append(options);
let menuAnchor: HTMLElement | undefined;
function closeOptions(restoreFocus = false) {
  options.hidden = true;
  if (restoreFocus) menuAnchor?.focus({ preventScroll: true });
}
function showOptions(event: MouseEvent | KeyboardEvent) {
  event.preventDefault(); hideDetails();
  menuAnchor = (event.target as HTMLElement).closest<HTMLElement>('.node-title') ?? graph;
  options.replaceChildren();
  if (menuAnchor.dataset.symbolId) {
    const key = menuAnchor.dataset.key, symbolId = menuAnchor.dataset.symbolId;
    const pin = button('Pin this symbol', () => { closeOptions(); send('pinNode', { key }); });
    pin.setAttribute('role', 'menuitem'); options.append(pin);
    if (['function', 'variable'].includes(menuAnchor.dataset.kind ?? '')) {
      for (let slot = 0; slot < 5; slot++) {
        const saved = currentSlots[slot];
        const save = button(`Save to slot ${slot + 1}${saved?.name ? ` · ${saved.name}` : ''}`, () => { closeOptions(); send('saveSlot', { slot, key, symbolId }); });
        save.disabled = saved?.locked ?? false; save.setAttribute('role', 'menuitem'); options.append(save);
      }
    }
  }
  const settings = button('Settings…', () => { closeOptions(); send('settings'); });
  settings.setAttribute('role', 'menuitem'); options.append(settings);
  const reset = button('Reset graph position', () => { closeOptions(); resetGraphPosition(); }); reset.setAttribute('role', 'menuitem'); options.append(reset);
  positionOptions(event);
}
function positionOptions(event: MouseEvent | KeyboardEvent) {
  options.hidden = false;
  const anchor = menuAnchor!.getBoundingClientRect();
  const x = 'clientX' in event ? event.clientX : anchor.left;
  const y = 'clientY' in event ? event.clientY : anchor.bottom;
  options.style.left = `${Math.max(4, Math.min(x, innerWidth - options.offsetWidth - 4))}px`;
  options.style.top = `${Math.max(4, Math.min(y, innerHeight - options.offsetHeight - 4))}px`;
  (options.querySelector<HTMLButtonElement>('button:not(:disabled)') ?? options).focus();
}
relation.oncontextmenu = showOptions;
graph.tabIndex = 0; graph.setAttribute('aria-label', 'Relation graph');
relation.addEventListener('keydown', event => {
  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showOptions(event);
});
function backKey(event: KeyboardEvent) {
  const target = event.target as HTMLElement;
  if (event.key !== 'Backspace' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
    target.closest('input, textarea, select') || target.isContentEditable) return;
  event.preventDefault(); hideDetails(popup.contains(target));
  if (canGoBack) send('back');
}
relation.addEventListener('keydown', backKey);
popup.addEventListener('keydown', backKey);
options.onkeydown = event => {
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeOptions(true); }
  if (event.key === 'Tab') closeOptions();
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const items = Array.from(options.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next].focus();
  }
};
document.addEventListener('pointerdown', event => { if (!options.contains(event.target as Node)) closeOptions(); });
let drag: { id: number; x: number; y: number; panX: number; panY: number; moved: boolean } | undefined;
graph.onpointerdown = event => {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement;
  functionPress = target.closest<HTMLElement>('.node-title')?.dataset.kind === 'function'
    ? { id: event.pointerId, x: event.clientX, y: event.clientY }
    : undefined;
  if (target.closest('.node, button, select')) return;
  hideDetails(); closeOptions();
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY, panX, panY, moved: false };
  graph.setPointerCapture(event.pointerId);
};
graph.onpointermove = event => {
  if (functionPress?.id === event.pointerId &&
      Math.hypot(event.clientX - functionPress.x, event.clientY - functionPress.y) >= dragThresholdPx) functionPress = undefined;
  if (!drag || drag.id !== event.pointerId) return;
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < dragThresholdPx) return;
  event.preventDefault(); drag.moved = true; graph.classList.add('panning');
  panX = drag.panX + dx; panY = drag.panY + dy; positionGraph();
};
function finishDrag() { drag = undefined; graph.classList.remove('panning'); }
graph.onpointerleave = event => {
  if (functionPress?.id === event.pointerId) functionPress = undefined;
};
graph.onpointerup = graph.onpointercancel = event => {
  if (event.type === 'pointercancel' && functionPress?.id === event.pointerId) functionPress = undefined;
  if (graph.hasPointerCapture(event.pointerId)) graph.releasePointerCapture(event.pointerId);
  finishDrag();
};
graph.onlostpointercapture = finishDrag;
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !popup.hidden) { event.preventDefault(); hideDetails(true); }
});
document.addEventListener('pointerdown', event => {
  if (!popup.contains(event.target as Node) && !popupAnchor?.contains(event.target as Node)) hideDetails();
});
graph.addEventListener('scroll', () => {
  // Focusing an off-screen node queues a scroll event before its details are opened.
  if (popup.hidden || graph.scrollLeft !== popupScrollLeft || graph.scrollTop !== popupScrollTop) hideDetails();
});
window.addEventListener('resize', () => hideDetails());
window.addEventListener('blur', () => hideDetails());
function showDetails(node: GraphNode, anchor: HTMLButtonElement, clicked = false) {
  if (restoringFocus) return;
  clearTimeout(closeTimer);
  if (popupKey === node.key && !popup.hidden) { clickedDetails ||= clicked; return; }
  hideDetails(); if(!popup.hidden)return; popupAnchor = anchor; popupKey = node.key;
  clickedDetails = clicked;
  anchor.setAttribute('aria-expanded', 'true');
  popup.replaceChildren(el('strong', `detail-name syntax-${node.kind}`, node.symbolId ? node.name : node.sites[0]?.name ?? node.name));
  const functions = node.kind === 'function' ? node.definitionCandidates : undefined;
  const form = functions?.every(candidate => candidate.definition === false) ? 'declaration' : 'definition';
  let folder = functions ? node.location.uri.slice(0, node.location.uri.lastIndexOf('/') + 1) : '';
  for (const { location } of functions ?? []) {
    while (folder && !location.uri.startsWith(folder)) folder = folder.slice(0, folder.slice(0, -1).lastIndexOf('/') + 1);
  }
  const contexts = new Map<string, number>();
  const pathLabel = (location: GraphNode['location']) => {
    const path = decodeURIComponent(location.uri.startsWith(folder) ? location.uri.slice(folder.length) : location.uri).replace(/^file:\/\//, '');
    if (!location.context || !functions) return path;
    if (!contexts.has(location.context)) contexts.set(location.context, contexts.size + 1);
    return `Context ${contexts.get(location.context)} · ${path}`;
  };
  const meta = el('div', 'detail-meta');
  const outgoing = node.direction === 'callees' || graph.dataset.flow === 'outgoing';
  if (functions) meta.append(el('span', 'detail-kind syntax-function', `${functions.length} ${outgoing ? 'callee' : 'caller'} ${form}s`));
  else meta.append(el('span', `detail-kind syntax-${node.kind}`, kindLabel(node)), document.createTextNode(' · '),
    el('span', 'detail-path', decodeURIComponent(node.location.uri)), el('span', 'detail-location', `:${node.location.line + 1}`));
  meta.title = meta.textContent ?? '';
  popup.append(meta);
  const firstCall = node.sites.find(isCallSite);
  let occurrence = firstCall ?? node.sites.find(site => canPreviewSite(node, site));
  let symbol = node.kind === 'function' && !node.sites[0]?.access && node.symbolId
    ? functions?.[0] ?? { id: node.symbolId, location: node.location, definition: node.definition } : undefined;
  const occurrenceButton = button('', () => showSource(occurrence));
  const symbolButton = button(symbol?.definition ? 'Definition' : 'Declaration', () => showSource(symbol));
  const sourceLocation = el('span', 'source-location');
  function showSource(target?: { id: string; location: GraphNode['location'] }) {
    if (!target || previewId === target.id) return;
    const { id, location } = target;
    const atSite = target === occurrence;
    if (atSite && functions) symbol = functions.find(candidate => candidate.id === occurrence?.ownerId) ?? symbol;
    occurrenceButton.textContent = occurrence && isCallSite(occurrence) ? 'Call site' : 'Reference';
    occurrenceButton.setAttribute('aria-pressed', String(atSite));
    symbolButton.setAttribute('aria-pressed', String(!atSite));
    sourceLocation.textContent = `${functions ? pathLabel(location) : filename(location.uri)}:${location.line + 1}`;
    sourceLocation.title = decodeURIComponent(location.uri);
    sitePreview.setAttribute('aria-label', `Source at ${sourceLocation.textContent}`);
    popup.querySelectorAll<HTMLButtonElement>('.site').forEach(row =>
      row.classList.toggle('previewing', (row.dataset.site ?? row.dataset.definition) === id));
    requestSite(id);
  }
  if (occurrence || symbol) {
    const panel = el('div', 'source-preview');
    if (occurrence && symbol) {
      const bar = el('div', 'preview-bar');
      bar.append(occurrenceButton, symbolButton, sourceLocation);
      panel.append(bar);
    }
    panel.append(sitePreview); popup.append(panel);
  }
  if (node.cycle) popup.append(el('div', 'condition detail-warning', 'Recursion: further expansion stopped on this path.'));
  if (node.ambiguous) popup.append(el('div', 'condition detail-warning', form === 'declaration'
    ? 'Only declarations were found for this call.'
    : 'Candidate: inferred targets, conditions or multiple definitions prevent a unique match.'));
  if (node.sites.some(site => site.callKind === 'ai-candidate')) popup.append(el('div', 'condition detail-warning', 'AI candidate: source evidence suggests a possible callback target. This is not proof of invocation.'));
  if (node.sites.some(site => site.callKind === 'registered' && site.kind === 'reference')) popup.append(el('div', 'condition', 'Registration: this function is explicitly assigned here. This is not proof of invocation.'));
  if (node.sites.some(site => site.callKind === 'registered' && site.kind === 'call')) popup.append(el('div', 'condition detail-warning', 'Registered candidate: an explicit registration and local alias suggest this callback target. This is not proof of invocation.'));
  if (node.callKind === 'macro' || node.sites.some(site => site.callKind === 'macro')) popup.append(el('div', 'condition detail-warning', 'Macro invocation: expansion is unavailable, incomplete, or leaves this recursive call.'));
  if (node.sites.some(site => site.macroUncertain)) popup.append(el('div', 'condition detail-warning', 'The macro may be undefined, or its definition lookup is incomplete.'));
  const showDefinitions = (definitions: NonNullable<GraphNode['definitionCandidates']>) => {
    popup.append(el('strong', 'detail-label', functions ? `Open ${form}` : `${definitions.length} macro definition candidates`));
    for (const candidate of definitions) {
      const label = `${pathLabel(candidate.location)}:${candidate.location.line + 1}`;
      const definition = button(label, () => { hideDetails(); send('open', { id: candidate.id, key: node.key }); },
        functions ? decodeURIComponent(candidate.location.uri) : `Open macro definition: ${decodeURIComponent(candidate.location.uri)}`);
      definition.className = 'site'; popup.append(definition);
      if (functions && symbol) {
        definition.dataset.definition = candidate.id;
        definition.onmouseenter = definition.onfocus = () => { symbol = candidate; showSource(candidate); };
      }
      if (candidate.cycle && !node.cycle) popup.append(condition('Recursive · this branch stops here'));
      if (functions && candidate.conditions.length) popup.append(condition(candidate.conditions.join(' · ')));
    }
  };
  if (!functions && node.definitionCandidates?.length) showDefinitions(node.definitionCandidates);
  if (node.callKind === 'indirect') popup.append(el('div', 'condition detail-warning', 'Indirect call: the runtime function target has not been resolved.'));
  if (node.callKind === 'unresolved') popup.append(el('div', 'condition detail-warning', 'Unresolved call: no matching function or macro was found in the analyzed scope.'));
  if (!functions && node.conditions.length) popup.append(condition(node.conditions.join(' · ')));
  if (node.sites.length) {
    const label = node.sites[0].access ? 'Variable uses' : node.sites.every(site => site.kind === 'call') ? 'Call sites' : 'References';
    popup.append(el('strong', 'detail-label', `${label} (${node.sites.length})`));
  }
  if (node.sites.some(site => site.access === 'address')) popup.append(el('div', 'condition', 'This location uses the address. Writes inside the receiving function are not tracked.'));
  for (const site of node.sites) {
    if(site.kind==='call'&&(site.callKind==='ai-candidate'||site.callKind==='user-confirmed'||site.indirect||site.inference?.incomplete))popup.append(createCallbackActions(site,send,()=>hideDetails()));
    if(site.callKind==='user-confirmed'){popup.append(el('strong','detail-label','User confirmed · Target selected by the user; not proof of invocation.'));if(site.manual?.originalTargetName)popup.append(el('div','detail-meta',`Original AI candidate: ${site.manual.originalTargetName}`));}
    if (site.argument) {
      popup.append(el('strong', 'detail-label argument-label', `Function argument #${site.argument.position} · via ${site.argument.callee}`));
      popup.append(el('div', 'condition', 'Passing a function does not prove that the receiving code invokes it.'));
    }
    if (site.inference) {
      popup.append(el('strong', 'detail-label', `${site.callKind === 'user-confirmed' ? 'User confirmed' : site.callKind === 'ai-candidate' ? 'AI candidate' : site.callKind === 'registered' ? site.kind === 'reference' ? 'Registration' : 'Registered candidate' : site.argument ? 'Argument value' : 'Inferred call'} · ${site.inference.expression}`));
      popup.append(condition(site.inference.expression));
      if (site.inference.incomplete) popup.append(el('div', 'condition detail-warning', 'Other targets may exist. ' + site.inference.reasons.join(' · ')));
      for (const [i, frame] of site.inference.evidence.entries()) {
        const id = site.id + ':evidence:' + i;
        const item = button('', () => send('preview', { id }));
        item.className = 'site evidence';
        item.append(el('span', 'site-kind', 'Evidence'), el('span', 'detail-path', frame.reason + ' · '), el('span', 'detail-location', `${filename(frame.location.uri)}:${frame.location.line + 1}`));
        item.ondblclick = () => send('open', { id });
        item.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); send('open', { id }); } };
        popup.append(item);
      }
    }
    if (site.expansion) {
      popup.append(el('strong', 'detail-label', `Macro-expanded ${site.argument ? 'argument' : 'call'} · ${site.expansion.chain.map(frame => frame.name).join(' → ')}`));
      for (const frame of site.expansion.chain) popup.append(el('div', 'detail-meta', `${frame.name} · ${filename(frame.location.uri)}:${frame.location.line + 1}`));
      popup.append(condition(site.expansion.text));
    }
    const b = button('', () => send('preview', { id: site.id, key: node.key }));
    const kind = el('span', 'site-kind', site.argument ? 'Function argument' : site.callKind === 'registered' && site.kind === 'reference' ? 'Registration' : site.kind === 'call' ? 'Call' : site.kind === 'declaration' ? 'Declaration' : 'Reference'); kind.dataset.kind = site.argument ? 'argument' : site.kind;
    b.append(site.access ? accessBadge(site.access) : kind, el('span', 'detail-path', functions ? pathLabel(site.location) : filename(site.location.uri)),
      el('span', 'detail-location', `:${site.location.line + 1}:${site.location.column + 1}`));
    b.className = 'site'; b.dataset.site = site.id;
    b.title = [site.location.uri, ...site.conditions].join('\n');
    if (site.conditions.length) b.append(el('span', 'badge', 'Conditional'));
    b.ondblclick = () => send('open', { id: site.id });
    b.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); send('open', { id: site.id }); } };
    popup.append(b);
    if (canPreviewSite(node, site))
      b.onmouseenter = b.onfocus = () => { occurrence = site; showSource(site); };
  }
  if (functions) showDefinitions(functions);
  showSource(firstCall ?? symbol ?? occurrence);
  if (canExpandNode(node)) {
    const actions = el('div', 'node-actions');
    actions.append(button(node.expanded ? '− Collapse' : '+ Expand', () => send(node.expanded ? 'collapse' : 'expand', { key: node.key })),
      button('Levels…', () => send('expandSpecial', { key: node.key }), 'Levels to expand from this node (Shift+→)'));
    popup.append(actions);
  }
  popupScrollLeft = graph.scrollLeft; popupScrollTop = graph.scrollTop;
  popup.hidden = false; popup.scrollTop = 0;
  positionDetails(anchor);
}
function positionDetails(anchor: HTMLButtonElement) {
  const rect = anchor.getBoundingClientRect();
  const right = rect.right + 10, left = rect.left - 10;
  const sideSpace = Math.floor(Math.max(left, innerWidth - right) - 8);
  const verticalSpace = Math.max(rect.top, innerHeight - rect.bottom) - 18;
  // Fit beside the node when neither vertical gap can show the code.
  popup.style.maxWidth = sitePreview.isConnected && sideSpace >= 270 && verticalSpace < 260
    ? `${sideSpace}px` : '';
  const width = popup.offsetWidth;
  const availableHeight = sideSpace >= width ? innerHeight - 16 : verticalSpace;
  popup.classList.toggle('compact-preview', sitePreview.isConnected && availableHeight < 260);
  popup.style.maxHeight = ''; popup.style.bottom = '';
  if (sideSpace >= width) {
    const after = right + width <= innerWidth - 8;
    const top = Math.max(8, Math.min(innerHeight - popup.offsetHeight - 8, rect.top - 6));
    popup.dataset.side = after ? 'right' : 'left';
    popup.style.left = `${after ? right : left - width}px`;
    popup.style.top = `${top}px`;
    popup.style.maxHeight = `${innerHeight - top - 8}px`;
    popup.style.setProperty('--tip-x', `${after ? right : left}px`);
    popup.style.setProperty('--tip-y', `${rect.top + rect.height / 2}px`);
  } else {
    const above = rect.top > innerHeight - rect.bottom;
    const center = rect.left + rect.width / 2;
    const edge = above ? rect.top - 10 : rect.bottom + 10;
    popup.dataset.side = above ? 'above' : 'below';
    popup.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, center - width / 2))}px`;
    popup.style.top = above ? 'auto' : `${edge}px`;
    if (above) popup.style.bottom = `${innerHeight - edge}px`;
    popup.style.maxHeight = `${(above ? edge : innerHeight - edge) - 8}px`;
    popup.style.setProperty('--tip-x', `${Math.max(22, Math.min(innerWidth - 22, center))}px`);
    popup.style.setProperty('--tip-y', `${edge}px`);
  }
  popup.classList.toggle('sticky-preview', sitePreview.isConnected && popup.clientHeight >= 280);
}
function drawNode(node: GraphNode): HTMLElement {
  const branch = el('div', 'branch');
  const calls = node.sites.filter(isCallSite);
  if (calls.length) {
    branch.classList.add('call-link');
    const direct = calls.some(site => !site.indirect && (!site.callKind || site.callKind === 'direct' || site.callKind === 'expanded'));
    if (!direct || node.callKind === 'indirect' || node.callKind === 'unresolved' || node.callKind === 'macro')
      branch.classList.add('candidate-link');
  } else if (node.sites.length && node.sites.every(site => site.argument || (site.callKind === 'registered' && site.kind === 'reference'))) {
    branch.classList.add('function-value');
  }
  const card = el('article', 'node'); card.dataset.nodeName = node.name;
  const openId = nodePreviewId(node, 'editor');
  const showSites = node.kind === 'function' && node.sites.length > 1 && !node.sites[0].access;
  const candidateCount = node.kind === 'function' ? node.definitionCandidates?.length ?? 0 : 0;
  const candidateLabel = candidateCount > 1 ? `${candidateCount} candidates` : '';
  const grouped = showSites || candidateCount > 1;
  const title = button('', event => {
    if (event.detail > 1) return;
    if (grouped) showDetails(node, title, true);
    send('selectNode', { key: node.key });
  }, '');
  title.className = 'node-title'; title.dataset.key = node.key;
  title.dataset.kind = node.kind;
  if (node.symbolId) title.dataset.symbolId = node.symbolId;
  if (openId) title.dataset.preview = openId;
  title.append(icon(node), el('span', 'symbol-name', node.symbolId ? node.name : node.sites[0]?.name ?? node.name));
  if (showSites) title.append(el('span', 'badge site-count', `×${node.sites.length}`));
  if (candidateLabel) title.append(el('span', 'badge candidate-count', candidateLabel));
  if (node.sites.some(site => site.callKind === 'user-confirmed')) title.append(el('span', 'badge user-confirmed', 'User confirmed'));
  if (node.sites.some(site => site.callKind === 'ai-candidate')) title.append(el('span', 'badge', 'AI candidate'));
  if (node.sites.some(site => site.callKind === 'registered' && site.kind === 'reference')) title.append(el('span', 'badge', 'Registration'));
  if (node.sites.some(site => site.callKind === 'registered' && site.kind === 'call')) title.append(el('span', 'badge', 'Registered candidate'));
  const accesses = [...new Set(node.sites.flatMap(site => site.access ? [site.access] : []))];
  for (const access of accesses) title.append(accessBadge(access, true));
  const status = [node.cycle ? 'Recursive' : '', candidateLabel || (node.ambiguous ? 'Candidate' : ''), node.callKind === 'indirect' ? 'Indirect call' : node.callKind === 'unresolved' ? 'Unresolved call' : '', node.conditions.length || node.sites.some(s => s.conditions.length) ? 'Conditional' : ''].filter(Boolean).join(', ');
  if (status) title.classList.add('uncertain');
  title.setAttribute('aria-label', [kindLabel(node) + ' ' + node.name, showSites ? `${node.sites.length} locations` : '', node.sites.some(site => site.argument) ? 'Function argument' : '', ...accesses.map(a => accessNames[a]), status].filter(Boolean).join(', '));
  title.setAttribute('aria-haspopup', 'dialog'); title.setAttribute('aria-controls', popup.id); title.setAttribute('aria-expanded', 'false');
  title.onmouseenter = () => scheduleHover(node, title);
  title.onmousemove = () => scheduleHover(node, title);
  title.onmouseleave = scheduleClose;
  title.onfocus = () => {
    if (title.matches(':focus-visible') || (grouped && clickedDetails)) showDetails(node, title, clickedDetails);
  };
  title.onblur = event => { if (!popup.contains(event.relatedTarget as Node)) hideDetails(); };
  title.onkeydown = event => {
    if (event.key === ' ') { event.preventDefault(); showDetails(node, title); }
    if (event.key === 'Tab' && !event.shiftKey && !popup.hidden && popupKey === node.key) {
      const first = popup.querySelector<HTMLButtonElement>('button');
      if (first) { event.preventDefault(); first.focus(); }
    }
    if (event.key === 'ArrowRight') { event.preventDefault(); send(event.shiftKey ? 'expandSpecial' : 'expand', { key: node.key }); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); send('collapse', { key: node.key }); }
    if (event.key === 'Enter' && openId) { event.preventDefault(); send('open', { id: openId }); }
  };
  card.append(title);
  branch.append(card);
  if (node.children.length) { const children = el('div', 'children'); node.children.forEach(n => children.append(drawNode(n))); branch.append(children); }
  return branch;
}
// Keep native selects mounted while background index/preview messages arrive.
const brand = el('strong', 'brand', 'Dynsight');
brand.append(el('span', 'muted', ` v${__EXTENSION_VERSION__}`));
const mode = el('select'); mode.title = 'Choose which relationships to show';
const depth = el('select'); depth.setAttribute('aria-label', 'Depth');
for (let n = 1; n <= 8; n++) { const option = el('option', '', `${n} ${n === 1 ? 'level' : 'levels'}`); option.value = String(n); depth.append(option); }
depth.title = 'Number of levels to expand from each symbol';
depth.onchange = () => send('depth', { value: Number(depth.value) });
const lock = button('', () => send('lock'));
let currentSlots: SlotSummary[] = [];
const symbolSlots = el('div', 'symbol-slots'); symbolSlots.setAttribute('role', 'group'); symbolSlots.setAttribute('aria-label', 'Saved symbols');
const slotControls = Array.from({ length: 5 }, (_, slot) => {
  const group = el('span', 'symbol-slot');
  const recall = button(String(slot + 1), () => send('recallSlot', { slot })); recall.className = 'slot-recall';
  const protect = button('🔓', () => send('lockSlot', { slot, locked: !currentSlots[slot]?.locked })); protect.className = 'slot-lock';
  const menu = (event: MouseEvent | KeyboardEvent) => {
    if (!currentSlots[slot]?.name) return;
    event.preventDefault(); hideDetails(); menuAnchor = recall; options.replaceChildren();
    const clear = button(`Clear slot ${slot + 1}`, () => { closeOptions(); send('clearSlot', { slot }); });
    clear.setAttribute('role', 'menuitem'); clear.disabled = currentSlots[slot].locked; options.append(clear); positionOptions(event);
  };
  group.oncontextmenu = menu;
  group.onkeydown = event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) menu(event); };
  group.append(recall, protect); symbolSlots.append(group);
  return { recall, protect };
});
function revealRoot() {
  hideDetails(); finishDrag(); resetGraphPosition();
  graphRootTitle()?.scrollIntoView({ block: 'center', inline: 'center' });
}
const goToPin = button('↩ Pin', () => {
  if (!rootKey) return;
  revealRoot();
  send('preview', { id: rootKey }); send('open', { id: rootKey });
}, 'Go to pinned symbol');
goToPin.setAttribute('aria-label', 'Go to pinned symbol'); goToPin.hidden = true;
const skipLabel = el('label', 'skip'); const skip = el('input'); skip.type = 'checkbox';
skipLabel.title = 'Skip branches disabled by literal #if/#elif 0 or 1. Macro conditions (#ifdef, #ifndef, defined) are kept; #define and #undef are not evaluated.';
skip.onchange = () => send('skip', { value: skip.checked }); skipLabel.append(skip, document.createTextNode('Skip inactive branches'));
const userGuide = button('Help', () => send('help'), '한국어 · 검색, 연결선과 스마트 추론, 설정, 문제 해결\nEnglish · Search, connection lines, Smart Analysis, settings and troubleshooting');
userGuide.setAttribute('aria-label', 'Help · 사용법');
userGuide.classList.add('user-guide');
const symbolSearch = el('div', 'symbol-search');
const symbolInput = el('input');
symbolInput.placeholder = 'Search functions or variables';
symbolInput.maxLength = 256;
symbolInput.autocomplete = 'off'; symbolInput.spellcheck = false;
symbolInput.setAttribute('role', 'combobox');
symbolInput.setAttribute('aria-label', 'Search symbols');
symbolInput.setAttribute('aria-autocomplete', 'list');
symbolInput.setAttribute('aria-expanded', 'false');
const searchPopup = el('div', 'symbol-search-popup'); searchPopup.hidden = true;
const searchStatus = el('div', 'symbol-search-status'); searchStatus.setAttribute('role', 'status');
const searchOptions = el('div'); searchOptions.id = 'symbol-search-results';
searchOptions.setAttribute('role', 'listbox'); searchOptions.setAttribute('aria-label', 'Matching symbols');
symbolInput.setAttribute('aria-controls', searchOptions.id);
searchPopup.append(searchStatus, searchOptions); symbolSearch.append(symbolInput, searchPopup);
let searchRequest = 0, activeMatch = 0;
let searchTimer: ReturnType<typeof setTimeout>;
let symbolSearchActive = true;
let preferredSymbol: string | undefined;
function clearSymbolMatches() {
  clearTimeout(searchTimer); searchRequest++;
  searchOptions.replaceChildren(); searchPopup.hidden = true;
  symbolInput.setAttribute('aria-expanded', 'false'); symbolInput.removeAttribute('aria-activedescendant');
}
function requestSymbols(preserveSelection = false) {
  const selected = searchOptions.children[activeMatch] as HTMLButtonElement | undefined;
  preferredSymbol = preserveSelection ? selected?.dataset.symbolId ?? preferredSymbol : undefined;
  clearSymbolMatches();
  const query = symbolInput.value.trim(), requestId = searchRequest;
  if (!query) return;
  hideDetails();
  searchPopup.hidden = false;
  searchStatus.textContent = symbolSearchActive ? 'Searching symbols…' : 'Search resumes when Dynsight is active.';
  if (!symbolSearchActive) return;
  searchTimer = setTimeout(() => send('searchSymbols', { requestId, query }), 120);
}
function highlightSearchMatch(index: number) {
  searchOptions.children[activeMatch]?.setAttribute('aria-selected', 'false');
  activeMatch = index;
  const option = searchOptions.children[activeMatch];
  option.setAttribute('aria-selected', 'true'); symbolInput.setAttribute('aria-activedescendant', option.id);
}
function showSymbolMatches(requestId: number, results: SymbolSearchResult[], unavailable: boolean) {
  if (requestId !== searchRequest) return;
  searchStatus.textContent = unavailable ? 'Symbol search is temporarily unavailable.' : results.length ? '' : 'No matching functions or variables.';
  searchOptions.replaceChildren(...results.map((result, index) => {
    const option = button('', () => {
      clearSymbolMatches();
      send('openSearchSymbol', { requestId, id: result.id });
    }, `${result.name} · ${result.path}:${result.line + 1}`);
    option.onmousedown = event => event.preventDefault();
    option.className = 'symbol-search-option'; option.id = `symbol-match-${index}`; option.tabIndex = -1;
    option.dataset.symbolId = result.id;
    option.setAttribute('role', 'option'); option.setAttribute('aria-selected', 'false');
    option.append(icon(result), el('span', 'symbol-name', result.name), el('span', 'symbol-form muted', `${kindNames[result.kind]} ${result.definition ? 'definition' : 'declaration'}`),
      el('span', 'symbol-search-path muted', `${result.path}:${result.line + 1}`));
    return option;
  }));
  symbolInput.setAttribute('aria-expanded', String(results.length > 0));
  const selected = preferredSymbol ? results.findIndex(result => result.id === preferredSymbol) : 0;
  activeMatch = -1;
  if (results.length && selected >= 0) {
    highlightSearchMatch(selected);
    searchOptions.children[selected].scrollIntoView({ block: 'nearest' });
  }
}
symbolInput.oninput = symbolInput.onfocus = () => requestSymbols();
symbolInput.onclick = () => { if (searchPopup.hidden) requestSymbols(); };
symbolSearch.addEventListener('focusout', event => {
  if (!symbolSearch.contains(event.relatedTarget as Node | null)) clearSymbolMatches();
});
document.addEventListener('pointerdown', event => {
  if (!searchPopup.hidden && !symbolSearch.contains(event.target as Node)) clearSymbolMatches();
});
symbolInput.onkeydown = event => {
  if (event.isComposing) return;
  if (searchPopup.hidden) {
    if (event.key === 'ArrowDown' && symbolInput.value.trim()) { event.preventDefault(); requestSymbols(); }
    return;
  }
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); clearSymbolMatches(); return; }
  const count = searchOptions.children.length;
  if (count && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    highlightSearchMatch(activeMatch < 0 ? (step > 0 ? 0 : count - 1) : (activeMatch + step + count) % count);
    searchOptions.children[activeMatch].scrollIntoView({ block: 'nearest' });
  } else if (count && activeMatch >= 0 && event.key === 'Enter') {
    event.preventDefault(); (searchOptions.children[activeMatch] as HTMLButtonElement).click();
  }
};
const toolbarActions = el('div', 'toolbar-actions');
toolbarActions.append(button('Rebuild index', () => send('refresh')),
  button('Settings', () => send('settings'), 'Configure layout, sorting, call graph direction and analysis scope'), userGuide);
const controls = el('div', 'toolbar-controls');
controls.append(mode, depth, lock, symbolSlots, goToPin, skipLabel, toolbarActions);
toolbar.append(brand, symbolSearch, controls);
let variableMode: boolean | undefined;
let candidateSignature: string | undefined;
let contextGit: ReturnType<typeof createContextGit> | undefined;
// A wrapped Git button can add a line break to Chromium's selection text.
// Copy only the selected slices of source, including intentional empty lines.
function copySource(code: HTMLElement, event: ClipboardEvent) {
  const selection = window.getSelection();
  if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!code.contains(range.commonAncestorContainer)) return;
  const lines: string[] = [];
  for (const source of Array.from(code.querySelectorAll('.source'))) {
    if (!range.intersectsNode(source)) continue;
    const part = document.createRange();
    part.selectNodeContents(source);
    if (source.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
    if (source.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
    lines.push(source.hasAttribute('data-empty') ? '' : part.toString().replace(/\r$/, ''));
  }
  if (!lines.length) return;
  event.clipboardData.setData('text/plain', lines.join('\n'));
  event.preventDefault();
}
let diagramSelected=false, flowRequest=0;
let showFlow: ((message:{gitId:number;requestId:number;flow?:ContextFlow})=>void) | undefined;
function addDiagram(heading: HTMLElement, code: HTMLElement, gitId: number) {
  const tabs=el('div','context-tabs'), diagram=el('div','context-flow');
  const source=button('코드',()=>select(false)), map=button('흐름도',()=>select(true),'현재 함수의 직접 호출 관계');
  tabs.append(source,map);
  heading.append(tabs);
  context.append(diagram);
  let requested=false;
  function select(enabled:boolean) {
    diagramSelected=enabled;
    code.hidden=enabled;
    diagram.hidden=!enabled;
    source.setAttribute('aria-pressed',String(!enabled));
    map.setAttribute('aria-pressed',String(enabled));
    if (enabled && !requested) {
      diagram.textContent='직접 호출 관계를 찾는 중…';
      requested=true;
      send('contextFlow',{gitId,requestId:++flowRequest});
    }
    if (!enabled) code.querySelector('.highlight')?.scrollIntoView({block:'center'});
  }
  showFlow=message=>{
    if (message.gitId!==gitId || message.requestId!==flowRequest) return;
    const {flow,requestId}=message;
    if (!flow) {
      diagram.textContent='이 위치를 포함하는 함수 정의를 찾지 못했습니다. 함수 안에서 다시 선택하세요.';
      requested=false;
      return;
    }
    const stops={end:'확인된 상위 호출은 여기까지',branch:'상위 호출 경로가 여러 개입니다',cycle:'재귀 호출에서 멈춤',limit:'상위 4단계까지 표시'};
    const note=el('div','flow-note','직접 호출 · '+stops[flow.stop]);
    if ([...flow.parents.flat(),...flow.children].some(n=>n.candidate)) note.append(el('span','flow-uncertain','? 확인 필요'));
    diagram.replaceChildren(note);
    let item=0;
    function level(nodes:FlowNode[], kind:string) {
      const row=el('div','flow-level '+kind);
      for (const n of nodes) {
        const index=item++, loc=n.location;
        const open=(site:boolean)=>send('openContextFlow',{gitId,requestId,item:index,site});
        const line=el('div','flow-row');
        const target=button('',()=>open(false),n.name+' · '+loc.uri.split('/').pop()+' L'+(loc.line+1)+' 정의 열기');
        target.append(el('span','flow-dot',kind==='here'?'현재':kind==='child'?'↳':'↓'),el('span','flow-name',n.name));
        line.append(target);
        if (n.candidate) line.append(el('span','flow-uncertain','?'));
        if (n.site) {
          const site=n.site;
          const jump=button('호출 L'+(site.line+1),()=>open(true),site.uri.split('/').pop()+' · 호출 위치 열기');
          jump.className='flow-line';
          line.append(jump);
        } else line.append(el('span','flow-line','정의 L'+(loc.line+1)));
        row.append(line);
      }
      diagram.append(row);
    }
    flow.parents.forEach(nodes=>level(nodes,'parent'));
    level([flow.current],'here');
    if (flow.children.length) level(flow.children,'child');
    else diagram.append(el('div','flow-note','연결된 하위 함수 정의 없음'));
    if (flow.truncated) diagram.append(el('div','flow-note','각 단계는 최대 6개까지 표시합니다.'));
    diagram.querySelector('.here')?.scrollIntoView({block:'nearest'});
  };
  select(diagramSelected);
}
function renderContext(preview: ViewState['context'], reveal: boolean) {
  const previewNext = JSON.stringify(preview);
  const changed = previewNext !== previewSignature;
  if (changed) {
    previewSignature = previewNext; showFlow=undefined; context.replaceChildren();
    contextGit?.dispose(); contextGit = undefined;
    const heading = el('div', 'pane-heading'); heading.append(el('strong', '', `Context v${__EXTENSION_VERSION__}`), el('span', 'muted', preview ? `${preview.path}:${preview.location.line + 1}` : 'Code preview'));
    context.append(heading);
    if (preview) {
      const code = el('div', 'code');
      code.oncopy = event => copySource(code, event);
      preview.text.split('\n').forEach((text, i) => {
        const line = el('div', 'code-line'); const number = i + preview.firstLine;
        if (number === preview.location.line) line.classList.add('highlight');
        const gutter = el('span', 'line-number');
        gutter.dataset.line = String(number + 1);
        gutter.setAttribute('aria-hidden', 'true');
        line.append(gutter);
        const source = el('span', 'source');
        let column = 0;
        for (const token of preview.tokens[i] ?? [{ text, kind: 'plain' }]) {
          const span = el('span', `syntax-${token.kind}`, token.text);
          span.dataset.column = String(column); column += token.text.length; source.append(span);
        }
        if (!text) { source.dataset.empty = ''; source.append(document.createTextNode(' ')); }
        line.onclick = event => {
          if (window.getSelection()?.isCollapsed === false) return;
          const token = (event.target as HTMLElement).closest<HTMLElement>('[data-column]');
          send('navigateContext', { uri: preview.location.uri, line: number, column: Number(token?.dataset.column ?? 0), text: text.replace(/\r$/, '') });
        };
        line.append(source); code.append(line);
      });
      context.append(code);
      if (preview.gitId !== undefined) {
        contextGit = createContextGit(preview.gitId, code, send);
        addDiagram(heading,code,preview.gitId);
      }
    } else context.append(el('div', 'empty', 'Select a symbol or call site in Relation.'));
  }
  if (changed || reveal) context.querySelector('.highlight')?.scrollIntoView({ block: 'center' });
}
let journeySignature = '';
function renderJourney(state: ViewState, graphChanged: boolean) {
  const steps = state.journey ?? [], next = JSON.stringify(steps);
  const changed = next !== journeySignature;
  if (changed) {
    journeySignature = next;
    journey.hidden = !steps.length;
    trail.replaceChildren();
    steps.forEach(({ key, name, id, location }, index) => {
      if (index) {
        const connected = key.slice(0, key.lastIndexOf('/')) === steps[index - 1].key;
        const separator = el('span', connected ? 'journey-arrow' : 'journey-branch', connected ? '→' : '↳');
        separator.setAttribute('aria-hidden', 'true');
        trail.append(separator);
      }
      const title = `${name} · ${filename(location.uri)}:${location.line + 1}`;
      trail.append(button(name, () => send('previewJourney', { index, key, id }), title));
    });
  }
  if (!steps.length && !changed) return;
  const active = trail.querySelectorAll('button')[state.journeyIndex ?? -1];
  if (active && !active.hasAttribute('aria-current')) {
    trail.querySelector('[aria-current]')?.removeAttribute('aria-current');
    active.setAttribute('aria-current', 'step');
    active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  if (!graphChanged && !changed) return;
  const visited = new Set(steps.map(step => step.key));
  const branches: HTMLElement[] = [];
  for (const title of Array.from(graph.querySelectorAll<HTMLElement>('.children > .branch > .node > .node-title'))) {
    const branch = title.closest<HTMLElement>('.branch')!;
    const traversed = visited.has(title.dataset.key!);
    branch.classList.toggle('journey-link', traversed);
    if (traversed) branches.push(branch);
  }
  // The trunk is shared with siblings. Paint only the distance to the parent's midpoint.
  const distances = branches.map(branch => branch.parentElement!.offsetHeight / 2 - branch.offsetTop - branch.offsetHeight / 2);
  graph.querySelectorAll('.journey-stem').forEach(stem => stem.remove());
  branches.forEach((branch, i) => {
    if (!distances[i]) return;
    const stem = el('span', 'journey-stem');
    stem.style.top = `calc(50% + ${Math.min(0, distances[i]) - 2}px)`;
    stem.style.height = `${Math.abs(distances[i]) + 4}px`;
    branch.append(stem);
  });
}
let evidenceKeys = '';
function renderEvidence(state: ViewState) {
  const links = state.evidence ?? [];
  evidence.hidden = !links.length;
  // Row keys are unique across questions. Keep the buttons in place while
  // changing the preview so keyboard focus and horizontal scroll survive.
  const keys = links.map(link => link.key).join(',');
  if (keys !== evidenceKeys) {
    evidenceKeys = keys;
    evidence.replaceChildren(el('span'));
    for (const [i, { location, role, file, key }] of links.entries()) {
      const title = file+':'+(location.line+1)+' · '+role;
      const hit = button((i+1)+'  '+role+' · L'+(location.line+1), () => send('openEvidence', {key}), title);
      hit.setAttribute('aria-label', title);
      evidence.append(hit);
    }
  }
  if (!links.length) return;
  evidence.firstElementChild!.textContent = state.locked ? '근거 · 고정됨' : '답변 근거';
  const active = state.context?.location;
  for (const [i, {location}] of links.entries()) {
    const hit = evidence.children[i+1];
    if (active && active.uri===location.uri && active.context===location.context && active.start===location.start)
      hit.setAttribute('aria-current', 'location');
    else hit.removeAttribute('aria-current');
  }
}
function render(state: ViewState, revealContext: boolean) {
  currentSlots = state.slots ?? [];
  slotControls.forEach(({ recall, protect }, slot) => {
    const saved = currentSlots[slot];
    recall.title = saved?.name ?? `Right-click a function or variable to save it to slot ${slot + 1}`; recall.disabled = !saved?.name;
    recall.setAttribute('aria-label', `Slot ${slot + 1}: ${saved?.name ?? 'empty'}`);
    protect.hidden = !saved?.name; protect.textContent = saved?.locked ? '🔒' : '🔓';
    protect.setAttribute('aria-label', `${saved?.locked ? 'Unlock' : 'Lock'} slot ${slot + 1}`);
    protect.setAttribute('aria-pressed', String(saved?.locked ?? false));
    protect.title = saved?.locked ? 'Unlock to allow replacement or clearing' : 'Protect from replacement or clearing';
  });
  canGoBack = state.canGoBack ?? false;
  const separate = state.contextLayout === 'separate';
  if (separate && contextGit) { contextGit.dispose(); contextGit = undefined; previewSignature = ''; }
  panes.classList.toggle('separate', separate); context.hidden = divider.hidden = separate;
  const variable = state.graph?.root.kind === 'variable';
  if (variable !== variableMode) {
    variableMode = variable;
    mode.setAttribute('aria-label', variable ? 'Variable access' : 'Relation type');
    mode.replaceChildren();
    const options = variable ? [['all', 'Variable · All uses'], ['read', 'R · Read (includes RW)'], ['write', 'W · Write (includes RW)'], ['readwrite', accessNames.readwrite], ['address', accessNames.address]]
      : [['references', 'References · All references'], ['callers', 'Callers · Direct calls'], ['callees', 'Callees · Called functions'], ['both', 'Callers & Callees']];
    for (const [value, label] of options) {
      const option = el('option', '', label); option.value = value; mode.append(option);
    }
  }
  const modeValue = variable ? state.accessFilter : state.mode;
  if (mode.value !== modeValue) mode.value = modeValue;
  mode.onchange = () => send(variable ? 'access' : 'mode', { value: mode.value });
  if (depth.value !== String(state.depth)) depth.value = String(state.depth);
  lock.textContent = state.locked ? 'Pinned · Follow paused' : 'Following selection'; lock.setAttribute('aria-pressed', String(state.locked));
  lock.disabled = !state.locked && !state.graph?.root.symbolId;
  lock.title = state.locked ? `Pinned to ${state.graph?.root.name ?? 'the current Relation'}. Click to unpin and follow the selected symbol. Right-click another node to change the pin.` : 'Click to pin the last symbol selected in Relation (or the current root) and pause following selection.';
  goToPin.hidden = !state.locked; goToPin.disabled = !state.graph?.root.symbolId;
  goToPin.title = state.graph ? `Go to pinned symbol: ${state.graph.root.name}` : 'Pinned symbol is unavailable';
  skip.checked = state.skipInactive;
  const choices = state.callback?.targets ?? state.candidates;
  const nextCandidates = JSON.stringify([choices, state.callback]);
  if (nextCandidates !== candidateSignature) {
    candidateSignature = nextCandidates;
    candidates.replaceChildren();
    candidates.classList.toggle('callback-candidates', !!state.callback);
    if (state.callback) {
      const note = el('span', 'muted callback-note', `Callback targets · ${state.callback.expression} · Candidates${state.callback.incomplete ? ' · Other targets may exist' : ''}`);
      note.title = state.callback.reasons.join('\n'); candidates.append(note);
      if (state.callback.reasons.length) {
        const diagnosis = el('details', 'callback-diagnosis');
        diagnosis.open = !choices.length;
        diagnosis.append(el('summary', '', 'Callback analysis'));
        for (const reason of state.callback.reasons) diagnosis.append(el('div', 'condition detail-warning', reason));
        candidates.append(diagnosis);
      }
    }
    if (choices.length) {
      const hasDeclarations = !state.callback && choices.some(candidate => candidate.definition === false);
      const noun = state.callback || hasDeclarations ? 'candidate' : 'definition';
      const label = el('label', '', `${choices.length} ${noun}${choices.length === 1 ? '' : 's'}`); label.htmlFor = 'definition-choice';
      const choice = el('select'); choice.id = 'definition-choice'; choice.setAttribute('aria-label', state.callback ? 'Select callback target' : hasDeclarations ? 'Select symbol' : 'Select definition');
      const placeholder = el('option', '', state.callback ? 'Select a callback target' : 'Select a file'); placeholder.value = ''; placeholder.disabled = true; placeholder.selected = true;
      choice.append(placeholder);
      for (const candidate of choices) {
        const form = hasDeclarations ? (candidate.definition ? 'definition · ' : 'declaration · ') : '';
        const option = el('option', '', `${state.callback ? candidate.name + ' · ' : form}${decodeURIComponent(candidate.location.uri).replace(/^file:\/\//, '')}:${candidate.location.line + 1}`);
        option.value = candidate.id; choice.append(option);
      }
      choice.onchange = () => send('choose', { id: choice.value });
      candidates.append(label, choice);
    }
  }
  renderEvidence(state);
  const direction = state.graph?.callers ? state.callGraphDirection ?? 'callers-left' : undefined;
  graph.dataset.flow = !variable && state.mode === 'callees' ? 'outgoing' : 'incoming';
  const name = state.graph?.root.name ?? state.callback?.expression ?? state.candidates[0]?.name ?? state.unresolvedType?.name ?? 'Select a symbol';
  const subject = el('span', 'relation-subject', name); subject.title = name;
  graphSummary.replaceChildren();
  graphHeader.title = variable ? '' : 'Solid arrow · Direct call\nDashed arrow · Callback candidate, indirect call or unresolved target\nDotted line · Argument or registration\nPlain line · Reference or declaration';
  if (direction) {
    const reversed = direction === 'callees-left';
    const callers = el('span', 'caller-key', reversed ? '← Callers' : 'Callers →');
    const callees = el('span', 'callee-key', reversed ? 'Callees ←' : '→ Callees');
    graphSummary.append(reversed ? callees : callers, subject, reversed ? callers : callees);
  } else graphSummary.append(subject);
  if (state.buildMatch) {
    const match = el('span', 'build-match', state.buildMatch);
    match.title = state.buildMatch; graphSummary.append(match);
  }
  if (state.graph) graphHeader.dataset.rootName = state.graph.root.name; else delete graphHeader.dataset.rootName;
  const nextRoot = state.graph?.root.symbolId;
  const rootChanged = nextRoot !== rootKey;
  const directionChanged = currentDirection !== direction;
  currentDirection = direction;
  if (rootChanged) { rootKey = nextRoot; finishDrag(); }
  const next = JSON.stringify([state.graph, direction, state.callback, state.unresolvedType]);
  salgu?.update(state, next !== signature);
  const graphChanged = next !== signature;
  if (sourceRevision !== state.sourceRevision) {
    sourceRevision = state.sourceRevision;
    // Edits to arguments or surrounding lines can leave the graph unchanged.
    if (!popup.hidden && !graphChanged && previewId) requestSite(previewId);
  }
  const key = graphChanged ? (document.activeElement as HTMLElement)?.dataset.key : undefined;
  const restoreSites = clickedDetails && key === popupKey && !rootChanged;
  let alignRoot = rootChanged || directionChanged;
  if (graphChanged) {
    // More results may arrive for the same root. Stop following it once the user navigates.
    alignRoot ||= !!initialScroll && !key && !panX && !panY &&
      graph.scrollLeft === initialScroll.left && graph.scrollTop === initialScroll.top;
    initialScroll = undefined;
    hideDetails(); closeOptions();
    signature = next; graph.replaceChildren();
    if (state.graph) {
      const tree = drawNode(state.graph.root);
      if (state.graph.callers) {
        tree.classList.add('dual-root');
        const outgoing = tree.querySelector<HTMLElement>(':scope > .children');
        outgoing?.classList.add('outgoing');
        if (direction === 'callees-left' && outgoing) {
          outgoing.classList.add('left-branches'); tree.prepend(outgoing);
        }
        if (state.graph.callers.length) {
          const incoming = el('div', 'children incoming');
          state.graph.callers.forEach(node => incoming.append(drawNode(node)));
          if (direction === 'callees-left') tree.append(incoming);
          else { incoming.classList.add('left-branches'); tree.prepend(incoming); }
        }
      }
      graph.append(tree);
    }
    else if (state.unresolvedType) graph.append(el('div', 'empty', `Definition not found for ${state.unresolvedType.tag ?? 'type'} ${state.unresolvedType.name}.`));
    else graph.append(el('div', 'empty', state.callback
      ? state.callback.targets.length ? 'Select a callback target above to explore its relations. Candidates do not prove runtime execution.' : 'No callback targets resolved at this call. Check analysis scope and notices; the pointer value may be unknown.'
      : state.candidates.length ? 'Select a symbol above to show its references.' : 'Search above or select a function or variable in C source to see its references.'));
    if (!alignRoot) positionGraph();
  }
  renderJourney(state, graphChanged);
  const rootTitle = graphRootTitle();
  const marker = rootTitle?.querySelector('.pin-marker');
  if (rootTitle && state.locked) {
    if (!marker) {
      const pin = el('span', 'pin-marker'); pin.title = 'Pinned root'; pin.setAttribute('aria-hidden', 'true');
      pin.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" transform="rotate(35 8 8)" d="M5 1h6v2l-1 1v4l2 2v1H9v4l-1 1-1-1v-4H4v-1l2-2V4L5 3z"/></svg>';
      rootTitle.append(pin);
    }
    rootTitle.setAttribute('aria-description', 'Pinned root. Following selection is paused.');
  } else { marker?.remove(); rootTitle?.removeAttribute('aria-description'); }
  const preview = state.context;
  if (state.contextLayout !== 'separate') renderContext(preview, revealContext);
  const previewFile = preview && locationKey(preview.location);
  popup.querySelectorAll<HTMLElement>('.site').forEach(site => site.classList.toggle('selected', site.dataset.site === `${previewFile}@${preview?.location.start}`));
  graph.querySelectorAll<HTMLElement>('.node-title').forEach(title => title.classList.toggle('selected', state.selectedNodeKey
    ? title.dataset.key === state.selectedNodeKey
    : title.dataset.preview === `${previewFile}#${preview?.location.start}` || title.dataset.preview === `${previewFile}@${preview?.location.start}`));
  const indexStatus = el('span', 'index-status', `${state.status} · ${state.fileCount} files`);
  indexStatus.title = indexStatus.textContent ?? '';
  footer.replaceChildren(indexStatus);
  footer.append(localProgress); renderLocal(state.diagnostics);
  if (state.linkMaps || state.buildStatus) renderBuild(state);
  footer.append(copilotProgress); renderCopilot(state.diagnostics?.copilot);
  diagnostics?.update(state.diagnostics, state);
  if (state.issues.length) {
    const details = el('details', 'warning');
    const included = state.inputNotices === undefined ? '' : ` · ${state.inputNotices} in verified build inputs`;
    const total = state.issueCount ?? state.issues.length;
    details.append(el('summary', '', `Analysis notices: ${total}${included}`));
    const counts = state.noticeCounts;
    if (counts) {
      const summary = [`Source failures ${counts.failed}`, `C syntax ${counts.syntax}`, `Macros ${counts.macro}`,
        `Callbacks ${counts.callback}`, counts.build && `Build ${counts.build}`, counts.other && `Other ${counts.other}`];
      details.append(el('div', '', summary.filter(Boolean).join(' · ')));
      for (const limit of state.noticeLimits ?? [])
        details.append(el('div', '', describeLimit(limit)));
      if (counts.syntax || counts.macro) details.append(el('div','muted','Check active defines and included headers under Build → Show observed inputs.'));
      if (counts.callback) details.append(el('div','muted','Check the affected function and its indirect targets before relying on a call path.'));
      if (total > state.issues.length) details.append(el('div', 'muted', `Showing ${state.issues.length} priority notices of ${total}.`));
    }
    details.append(el('pre', '', state.issues.slice(0, 100).join('\n')));
    footer.append(details);
  }
  if (state.graph?.truncated) {
    const omitted = state.graph.omittedDirect;
    const detail = omitted ? ' · Hidden direct ' + Object.entries(omitted).map(([side, count]) => `${side} ${count}`).join(', ') : '';
    footer.append(el('span', 'warning', 'Limited to 300 nodes' + detail));
  }
  footer.append(shortcuts);
  footer.append(button('Diagnostics', () => diagnostics?.open(), 'Show memory measurements for a screenshot'));
  if (alignRoot) resetGraphPosition();
  if (key) {
    const title = Array.from(graph.querySelectorAll<HTMLButtonElement>('.node-title')).find(b => b.dataset.key === key);
    clickedDetails = restoreSites && !!title?.querySelector('.site-count, .candidate-count');
    (title ?? graph).focus({ preventScroll: true });
  }
}
window.addEventListener('message', event => {
  if (event.data?.type === 'contextFlowResult') showFlow?.(event.data);
  if (event.data?.type === 'contextGitResult') contextGit?.receive(event.data);
  if (event.data?.type === 'checkPanel' && !contextOnly && toolbar.isConnected && graph.isConnected) {
    send('panelStatus', { panel: document.body.dataset.panel, request: event.data.request,
      root: graph.querySelector(':scope > .branch > .node > .node-title .symbol-name')?.textContent });
  }
  if (event.data?.type === 'symbolSearchIndex' && !contextOnly) {
    symbolSearchActive = event.data.active === true;
    if (!searchPopup.hidden) requestSymbols(true);
  }
  if (event.data?.type === 'symbolSearchResults' && !contextOnly) showSymbolMatches(event.data.requestId, event.data.results, event.data.unavailable);
  if (event.data?.type === 'mascotAvailability') {
    const { available, enabled, automatic, guide } = event.data;
    mascot?.setAvailable(available === true && enabled === true && automatic !== false);
    salgu?.enable(guide === true, available === true);
  }
  if (event.data?.type === 'salguResult') salgu?.result(event.data);
  if (event.data?.type === 'callSitePreview') showSitePreview(event.data.requestId, event.data.preview);
  if (event.data?.type === 'diagnostics') { diagnostics?.update(event.data.diagnostics); renderCopilot(event.data.diagnostics?.copilot); renderLocal(event.data.diagnostics); }
  if (event.data?.type === 'state' && !contextOnly) render(event.data.state, event.data.revealContext);
  if (event.data?.type === 'revealRoot' && !contextOnly && event.data.id === rootKey) revealRoot();
  if (event.data?.type === 'context' && contextOnly) renderContext(event.data.context, event.data.revealContext);
});
document.getElementById('loading')?.remove();
send(contextOnly ? 'readyContext' : 'ready', { panel: document.body.dataset.panel });
