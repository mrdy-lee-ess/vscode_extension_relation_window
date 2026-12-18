import type { ContextCommit, ContextLine } from '../src/context-git';

interface GitResult {
  gitId: number; action: string; status?: string; name?: string; commit?: ContextCommit;
  nameRow?: number; nameChanged?: boolean; firstRow?: number; lastRow?: number; initialHash?: string;
  lines?: ContextLine[]; commits?: ContextCommit[]; offset?: number; more?: boolean; hash?: string; patch?: string;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function details(commit: ContextCommit) {
  const date = new Date(commit.time * 1000);
  const short = date.toLocaleDateString('sv-SE');
  const id = commit.hash.slice(0, 8);
  const format = (when: string) => [id, commit.author, when, commit.subject].join(' · ');
  return { id, short, title: format(date.toLocaleString()), inline: format(short) };
}

function appendCommit(row: HTMLElement, commit: ContextCommit) {
  const { id, short, title } = details(commit);
  row.title = title;
  row.append(element('span', 'git-id muted', id), element('span', 'git-author muted', commit.author),
    element('span', 'git-date muted', short), element('span', 'git-subject', commit.subject));
}

export function createContextGit(gitId: number, code: HTMLElement, send: (type: string, data: object) => void) {
  const request = (action: string, data = {}) => send('contextGit', { gitId, action, ...data });
  const bar = element('div', 'context-git');
  code.before(bar);
  const list = element('div', 'git-history');
  const toggle = element('button', 'git-toggle', 'History');
  list.hidden = true;
  toggle.setAttribute('aria-label', 'History');
  toggle.setAttribute('aria-expanded', 'false');
  const load = (offset: number) => {
    list.append(element('div', 'git-note muted', 'Loading history…'));
    request('history', { offset });
  };
  toggle.onclick = () => {
    list.hidden = !list.hidden;
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    if (!list.hidden && !list.childElementCount) load(0);
  };
  let selected: HTMLButtonElement | undefined;
  const diff = element('pre', 'git-diff');
  const addCommit = (commit: ContextCommit, offset: number) => {
    const row = element('button', 'git-commit');
    row.dataset.hash = commit.hash;
    appendCommit(row, commit);
    row.setAttribute('aria-expanded', 'false');
    row.onclick = () => {
      selected?.setAttribute('aria-expanded', 'false');
      diff.remove();
      if (selected === row) { selected = undefined; return; }
      selected = row;
      row.setAttribute('aria-expanded', 'true');
      diff.textContent = 'Loading changes…';
      row.after(diff);
      request('diff', { offset, hash: commit.hash });
    };
    list.append(row);
  };

  // An initially collapsed pane may become visible without another preview message.
  const visible = new ResizeObserver(() => {
    if (!code.isConnected || !code.clientWidth) return;
    visible.disconnect();
    request('summary');
    request('blame');
  });
  const timer = setTimeout(() => visible.observe(code), 120);
  const annotate = (line: HTMLElement, commit: ContextLine, mode: 'name' | 'change' | 'hover' | 'title') => {
    const { title, inline } = commit === 'uncommitted' ? { title: 'Uncommitted', inline: 'Uncommitted' } : details(commit);
    if (mode === 'name') line.dataset.functionTitle = title;
    else line.dataset.lineTitle = title;
    if (mode !== 'title') line.dataset.blame = inline;
    if (mode === 'name' || mode === 'change') line.classList.add('git-inline');
    const { functionTitle, lineTitle } = line.dataset;
    line.title = functionTitle && lineTitle && functionTitle !== lineTitle
      ? 'Function · ' + functionTitle + '\nLine · ' + lineTitle : functionTitle ?? title;
  };
  const receive = (result: GitResult) => {
    if (result.gitId !== gitId) return;
    if (result.action === 'summary') {
      if (result.status === 'changed') bar.replaceChildren(element('div', 'git-note muted', 'Git comparison unavailable for this preview'));
      const label = result.nameChanged ? 'uncommitted' : result.commit;
      if (!label) return;
      const nameLine = result.nameRow !== undefined && code.children[result.nameRow];
      if (nameLine instanceof HTMLElement) annotate(nameLine, label, 'name');
      if (!result.commit) {
        bar.replaceChildren(element('div', 'git-note muted', result.name + ' · Uncommitted'));
        return;
      }
      const summary = element('div', 'git-summary');
      summary.append(element('strong', 'git-function', result.name), toggle);
      appendCommit(summary, result.commit);
      bar.replaceChildren(summary, list);
    } else if (result.action === 'blame') {
      const { firstRow, lastRow, lines, initialHash, nameRow } = result;
      if (!lines) return;
      // Wrapped annotations can double row heights. Keep the reader's place when Git responds.
      const viewport = code.getBoundingClientRect();
      const selectedLine = code.querySelector('.highlight');
      const position = selectedLine?.getBoundingClientRect();
      const anchor = position && position.top >= viewport.top && position.bottom <= viewport.bottom
        ? selectedLine : Array.from(code.children).find(row => row.getBoundingClientRect().bottom > viewport.top);
      const top = anchor?.getBoundingClientRect().top;
      let group: string | undefined;
      lines.forEach((commit, i) => {
        const line = code.children[i] as HTMLElement;
        const source = line?.querySelector('.source')?.textContent?.trim();
        const key = commit === 'uncommitted' ? commit : commit.hash;
        if (key !== group) group = undefined;
        if (!source) return;
        if (firstRow === undefined || lastRow === undefined || i < firstRow || i > lastRow) {
          annotate(line, commit, 'hover');
          return;
        }
        if (commit !== 'uncommitted' &&
            (!initialHash || commit.hash === initialHash || nameRow === undefined || i <= nameRow || /^[{};]+$/.test(source))) {
          annotate(line, commit, 'title');
          return;
        }
        line.classList.add('git-changed');
        // Keep a multiline edit's single label on the function name when it includes that row.
        const reachesName = !group && nameRow !== undefined && i < nameRow && lines[nameRow] === 'uncommitted' &&
          lines.slice(i, nameRow).every(item => item === 'uncommitted');
        annotate(line, commit, i === nameRow || (!group && !reachesName) ? 'change' : 'title');
        group = key;
      });
      if (anchor && top !== undefined) code.scrollTop += anchor.getBoundingClientRect().top - top;
    } else if (result.action === 'history') {
      const loading = list.querySelector('.git-note');
      if (!result.commits) { if (loading) loading.textContent = 'History unavailable'; return; }
      loading?.remove();
      const offset = result.offset ?? 0, next = offset + result.commits.length;
      result.commits.forEach((commit, i) => addCommit(commit, offset + i));
      if (result.more) {
        const more = element('button', 'git-more', 'Load older commits');
        more.onclick = () => { more.remove(); load(next); };
        list.append(more);
      }
    } else if (result.action === 'diff' && selected && result.hash === selected.dataset.hash) {
      diff.replaceChildren();
      for (const line of (result.patch || 'Changes unavailable').split('\n')) {
        const kind = line.startsWith('+') ? 'git-added' : line.startsWith('-') ? 'git-removed' : line.startsWith('@@') ? 'muted' : '';
        diff.append(element('span', kind, line + '\n'));
      }
      selected.scrollIntoView({ block: 'nearest' });
    }
  };
  return { receive, dispose() { clearTimeout(timer); visible.disconnect(); } };
}
