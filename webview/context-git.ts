import type { ContextCommit, ContextCommitDetails, ContextLine } from '../src/context-git';

interface GitResult {
  gitId: number; action: string; status?: string; name?: string; commit?: ContextCommit;
  nameRow?: number; nameChanged?: boolean; firstRow?: number; lastRow?: number; initialHash?: string;
  lines?: ContextLine[]; commits?: ContextCommit[]; offset?: number; more?: boolean; hash?: string; patch?: string;
  requestId?: number; details?: ContextCommitDetails;
}

let commitRequest = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function formatCommit(commit: ContextCommit) {
  const date = new Date(commit.time * 1000);
  const short = date.toLocaleDateString('sv-SE');
  const id = commit.hash.slice(0, 8);
  const format = (when: string) => [id, commit.author, when, commit.subject].join(' · ');
  return { id, short, title: format(date.toLocaleString()), inline: format(short) };
}

function appendCommit(row: HTMLElement, commit: ContextCommit) {
  const { id, short, title } = formatCommit(commit);
  row.title = title;
  row.append(element('span', 'git-id muted', id), element('span', 'git-author muted', commit.author),
    element('span', 'git-date muted', short), element('span', 'git-subject', commit.subject));
}

function renderDetails(body: HTMLElement, info?: ContextCommitDetails) {
  if (!info) { body.textContent = 'Commit details unavailable'; return; }
  const byline = element('div', 'git-byline');
  byline.append(element('strong', '', info.author), ' <' + info.email + '> · ' + info.date.replace('T', ' '));
  body.replaceChildren(byline, element('div', 'git-message', info.message));
  const count = info.fileCount;
  const limit = count > info.files.length ? ' (first ' + info.files.length + ' shown)' : '';
  body.append(element('div', 'git-file-count muted', count + (count === 1 ? ' file changed' : ' files changed') + limit));
  for (const file of info.files) {
    const row = element('div', 'git-file');
    row.append(element('span', '', file.path));
    if (file.added === '-') row.append(element('span', 'muted', 'Binary'));
    else row.append(element('span', 'git-additions', '+' + file.added), element('span', 'git-deletions', '−' + file.removed));
    body.append(row);
  }
}

export function createContextGit(gitId: number, code: HTMLElement, send: (type: string, data: object) => void) {
  const request = (action: string, data = {}) => send('contextGit', { gitId, action, ...data });
  const bar = element('div', 'context-git');
  code.before(bar);
  const list = element('div', 'git-history');
  const toggle = element('button', 'git-toggle', 'History');
  list.hidden = true;
  bar.append(list);
  toggle.setAttribute('aria-label', 'History');
  toggle.setAttribute('aria-expanded', 'false');
  const load = (offset: number) => {
    list.append(element('div', 'git-note muted', 'Loading history…'));
    request('history', { offset });
  };
  let selected: { row: HTMLButtonElement; requestId: number } | undefined;
  const panel = element('section', 'git-details');
  const heading = element('div', 'git-detail-heading');
  const close = element('button', 'git-close', '×');
  close.setAttribute('aria-label', 'Close commit details');
  const body = element('div', 'git-detail-body');
  panel.append(heading, body);
  const diff = element('pre', 'git-diff');
  const dismiss = () => {
    selected?.row.setAttribute('aria-expanded', 'false');
    selected = undefined;
    panel.remove();
    diff.remove();
  };
  close.onclick = () => { selected?.row.focus(); dismiss(); };
  toggle.onclick = () => {
    dismiss();
    list.hidden = !list.hidden;
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    if (!list.hidden && !list.childElementCount) load(0);
  };
  const linkCommit = (row: HTMLButtonElement, commit: ContextCommit, offset?: number) => {
    row.dataset.hash = commit.hash;
    row.setAttribute('aria-expanded', 'false');
    row.onclick = event => {
      event.stopPropagation();
      const collapse = selected?.row === row;
      dismiss();
      if (collapse) return;
      const requestId = ++commitRequest;
      selected = { row, requestId };
      row.setAttribute('aria-expanded', 'true');
      heading.replaceChildren(element('span', 'git-id', commit.hash), close);
      body.textContent = 'Loading commit details…';
      request('details', { hash: commit.hash, requestId });
      if (offset !== undefined) {
        diff.textContent = 'Loading changes…';
        row.after(panel, diff);
        request('diff', { offset, hash: commit.hash, requestId });
      } else {
        list.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        list.before(panel);
      }
      panel.scrollTop = 0;
    };
    row.onkeydown = event => { if (event.key === 'Escape' && selected?.row === row) dismiss(); };
  };
  const addCommit = (commit: ContextCommit, offset: number) => {
    const row = element('button', 'git-commit');
    appendCommit(row, commit);
    linkCommit(row, commit, offset);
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
    const { title, inline } = commit === 'uncommitted' ? { title: 'Uncommitted', inline: 'Uncommitted' } : formatCommit(commit);
    if (mode === 'name') line.dataset.functionTitle = title;
    else line.dataset.lineTitle = title;
    if (mode !== 'title') {
      line.querySelector('.git-annotation')?.remove();
      const label = element(commit === 'uncommitted' ? 'span' : 'button', 'git-annotation');
      label.setAttribute('aria-label', inline);
      if (label instanceof HTMLButtonElement && commit !== 'uncommitted') linkCommit(label, commit);
      line.append(label);
    }
    if (mode === 'name' || mode === 'change') line.classList.add('git-inline');
    const { functionTitle, lineTitle } = line.dataset;
    line.title = functionTitle && lineTitle && functionTitle !== lineTitle
      ? 'Function · ' + functionTitle + '\nLine · ' + lineTitle : functionTitle ?? title;
  };
  const receive = (result: GitResult) => {
    if (result.gitId !== gitId) return;
    if (result.action === 'summary') {
      if (result.status === 'changed') bar.prepend(element('div', 'git-note muted', 'Git comparison unavailable for this preview'));
      const label = result.nameChanged ? 'uncommitted' : result.commit;
      if (!label) return;
      const nameLine = result.nameRow !== undefined && code.children[result.nameRow];
      if (nameLine instanceof HTMLElement) annotate(nameLine, label, 'name');
      if (!result.commit) {
        bar.prepend(element('div', 'git-note muted', result.name + ' · Uncommitted'));
        return;
      }
      const summary = element('div', 'git-summary');
      const latest = element('button', 'git-latest');
      appendCommit(latest, result.commit);
      linkCommit(latest, result.commit);
      summary.append(element('strong', 'git-function', result.name), toggle, latest);
      bar.prepend(summary);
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
    } else if (!selected || result.requestId !== selected.requestId || result.hash !== selected.row.dataset.hash) {
      return;
    } else if (result.action === 'details') {
      renderDetails(body, result.details);
      selected.row.scrollIntoView({ block: diff.isConnected ? 'start' : 'nearest', inline: 'nearest' });
      if (bar.scrollHeight > bar.clientHeight) panel.scrollIntoView({ block: 'start' });
      // Nearest-edge scrolling can round down after the detail pane resizes.
      if (code.contains(selected.row)) {
        const bottom = selected.row.getBoundingClientRect().bottom - code.getBoundingClientRect().bottom;
        if (bottom > 0) code.scrollTop += Math.ceil(bottom);
      }
    } else if (result.action === 'diff' && diff.isConnected) {
      diff.replaceChildren();
      for (const line of (result.patch || 'Changes unavailable').split('\n')) {
        const kind = line.startsWith('+') ? 'git-added' : line.startsWith('-') ? 'git-removed' : line.startsWith('@@') ? 'muted' : '';
        diff.append(element('span', kind, line + '\n'));
      }
      if (bar.scrollHeight <= bar.clientHeight) selected.row.scrollIntoView({ block: 'nearest' });
    }
  };
  return { receive, dispose() { clearTimeout(timer); visible.disconnect(); } };
}
