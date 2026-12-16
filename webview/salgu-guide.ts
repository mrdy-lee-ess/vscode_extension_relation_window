import type { SalguItem, ViewState } from '../src/view-state';

const topics = { callers: 'Call sites', callees: 'Outgoing calls', read: 'Reads', write: 'Writes', references: 'References' };
type Result = { requestId: number; rootId: string; items: SalguItem[]; truncated: boolean; unavailable?: boolean };

export function createSalguGuide(send: (type: string, data: object) => void) {
  const button = (label: string, action?: () => void) => {
    const item = document.createElement('button');
    item.type = 'button'; item.textContent = label; if (action) item.onclick = action;
    return item;
  };
  const guideLabel = 'Code Guide';
  const trigger = button(guideLabel);
  trigger.className = 'salgu-trigger';
  trigger.hidden = true;
  trigger.title = 'Explore calls, references, and definitions';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.insertAdjacentHTML('afterbegin', `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round">
    <path d="M5 8h3V4h3M8 8v4h3"/>
    <circle cx="3.5" cy="8" r="1.5"/><circle cx="12.5" cy="4" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/>
  </svg>`);

  const panel = document.createElement('section');
  panel.className = 'salgu-guide'; panel.popover = 'auto'; panel.lang = 'en';
  panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', guideLabel);
  const heading = document.createElement('header');
  const subject = document.createElement('strong');
  const prompt = document.createElement('div');
  prompt.setAttribute('role', 'status');
  const close = button('×', () => { panel.hidePopover(); trigger.focus(); });
  close.setAttribute('aria-label', 'Close');
  heading.append(subject, prompt, close);
  const choices = document.createElement('div');
  const back = button('‹  Ask another question', menu);
  panel.append(heading, choices, back);
  document.body.append(panel);

  let state: ViewState;
  let requestId = 0, topic = '';
  const visible = () => panel.matches(':popover-open');
  function show(text: string, actions: HTMLButtonElement[], home = false) {
    prompt.textContent = text;
    choices.replaceChildren(...actions);
    choices.hidden = !actions.length; back.hidden = home;
    panel.scrollTop = 0;
    if (visible()) (actions[0] ?? back).focus({ preventScroll: true });
  }
  function location(name: string, path: string, line: number, open: () => void, candidate = false) {
    const item = button(name, () => { panel.hidePopover(); open(); });
    if (candidate) {
      const tag = document.createElement('small'); tag.textContent = 'Candidate'; item.append(tag);
    }
    const file = document.createElement('code'); file.textContent = `${path}:${line}`;
    item.append(file);
    return item;
  }
  function fileName(uri: string) {
    return decodeURIComponent(uri.split('/').at(-1)!);
  }
  function count(n: number, noun: string) {
    return `${n.toLocaleString('en')} ${noun}${n === 1 ? '' : 's'}`;
  }
  function menu() {
    requestId++;
    const { graph, callback, candidates } = state;
    const root = graph?.root;
    subject.textContent = root?.name ?? callback?.expression ?? guideLabel;
    subject.title = subject.textContent;
    const actions: HTMLButtonElement[] = [];
    if (root?.symbolId) {
      const rootId = root.symbolId;
      const ask = (label: string, question: keyof typeof topics) => actions.push(button(label, () => {
        topic = topics[question];
        show('Searching the local index…', []);
        send('salguQuery', { requestId: ++requestId, rootId, question });
      }));
      if (root.kind === 'function') {
        ask('Who calls this function?', 'callers'); ask('What does it call?', 'callees');
      } else if (root.kind === 'variable') {
        ask('Where is it read?', 'read'); ask('Where is it written?', 'write');
      }
      ask('Where is it referenced?', 'references');
      const question = root.definition ? 'Where is it defined?' : 'Where is it declared?';
      actions.push(button(question, () => show(root.definition ? 'Definition' : 'Declaration', [
        location(root.name, fileName(root.location.uri), root.location.line + 1, () => send('open', { id: rootId })),
      ])));
    } else if (callback || candidates.length) {
      const targets = callback ? callback.targets.filter(t => callback.localTargetIds?.includes(t.id)) : candidates;
      actions.push(button(callback ? 'What could this call?' : 'Which symbols match?', () => {
        show(!targets.length ? 'No candidates found in the local index.' : callback
          ? 'Possible targets. The actual call depends on runtime conditions.' : 'Choose a symbol to inspect.',
        targets.map(t => location(t.name, fileName(t.location.uri), t.location.line + 1, () => send('choose', { id: t.id }), !!callback)));
      }));
    }
    actions.push(button('What’s the analysis status?', () => {
      const issues = state.issueCount ?? state.issues.length;
      show(`${count(state.fileCount, 'file')} · ${count(issues, 'issue')}\n${state.status}`, []);
    }));
    show(actions.length > 1 ? 'What would you like to know?' : 'Select a function or variable in your code.', actions, true);
  }
  trigger.popoverTargetElement = panel;
  panel.addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState === 'open') {
      if (!state) { event.preventDefault(); return; }
      menu();
      const box = trigger.getBoundingClientRect();
      panel.style.setProperty('--anchor', `${box.bottom + 5}px`);
      panel.style.right = `${Math.max(6, innerWidth - box.right)}px`;
    } else requestId++;
  });
  window.addEventListener('resize', () => { if (visible()) panel.hidePopover(); });
  choices.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(choices.querySelectorAll('button'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  });
  panel.addEventListener('toggle', () => { if (visible()) choices.querySelector('button')?.focus({ preventScroll: true }); });
  return {
    trigger,
    open() { if (!trigger.hidden && state && !visible()) panel.showPopover(); },
    enable(enabled: boolean, active: boolean) {
      trigger.hidden = !enabled;
      if ((!enabled || !active) && visible()) panel.hidePopover();
    },
    update(next: ViewState, changed: boolean) {
      if (visible() && (changed || (!next.graph && JSON.stringify(next.candidates) !== JSON.stringify(state.candidates)))) panel.hidePopover();
      state = next;
    },
    result(reply: Result) {
      if (!visible() || reply.requestId !== requestId || reply.rootId !== state.graph?.root.symbolId) return;
      const { items, truncated, unavailable } = reply;
      const candidates = items.filter(item => item.candidate).length;
      let text = `${topic} · ${count(items.length, 'result')}${candidates ? ` (${count(candidates, 'candidate')})` : ''}`;
      if (!items.length) text = 'No matches in the current analysis scope.';
      if (truncated) text += '\nShowing partial results.';
      if (unavailable) text = 'Results are unavailable. Please ask again.';
      show(text, items.map(({ name, path, line, candidate }, index) => location(name, path, line,
        () => send('salguOpen', { requestId: reply.requestId, rootId: reply.rootId, index }), candidate)));
    },
  };
}
