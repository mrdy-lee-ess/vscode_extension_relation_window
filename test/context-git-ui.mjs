import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await mkdir('output/playwright', { recursive: true });
  for (const separate of [false, true]) {
    const page = await browser.newPage({ viewport: { width: separate ? 360 : 1440, height: 640 } });
    page.setDefaultTimeout(3000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.setContent(`<body class="${separate ? 'vscode-light' : 'vscode-dark'}" data-view="${separate ? 'context' : 'relation'}"><div id="app"></div></body>`);
    await page.evaluate(() => {
      window.sent = [];
      window.acquireVsCodeApi = () => ({ postMessage: m => window.sent.push(m) });
    });
    await page.addStyleTag({ path: 'dist/webview.css' });
    await page.addScriptTag({ path: 'dist/webview.js' });
    const dispatch = data => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), data);
    const source = ['int check_fault(int current)', '{', '    int limit = 42;', '    int value = current;',
      '    value += offset;', '    check_sensor();', '    if (value < 0) return 0;', '    return value > limit;', '}', '', 'void other(void) {}'];
    const show = (gitId, contextLayout = 'combined', selected = 0) => {
      const context = { gitId, path: 'src/control.c', firstLine: 117, location: { line: 117 + selected, uri: 'file:///src/control.c', start: 700 },
        text: source.join('\n'), tokens: source.map(text => [{ kind: 'plain', text }]) };
      return dispatch(separate ? { type: 'context', context } : { type: 'state', state: {
        context, contextLayout, mode: 'references', candidates: [], depth: 1, fileCount: 1, status: 'Ready', issues: []
      } });
    };
    const result = (action, payload) => dispatch({ type: 'contextGitResult', gitId: 1, action, ...payload });
    const requests = () => page.evaluate(() => window.sent.filter(m => m.type === 'contextGit'));
    const commit = { hash: 'ab872b3c'.repeat(5), time: 1797148800, author: 'J Lee', subject: 'Adjust current limit <trace>' };
    const previous = { hash: 'b50c2a24'.repeat(5), time: 1796090400, author: 'Kim', subject: 'Add fault check' };
    const added = { hash: '6830ba52'.repeat(5), time: 1796800000, author: 'Park', subject: 'Compare with limit' };
    const rows = page.locator('.code-line');
    const inline = i => rows.nth(i).evaluate(e => getComputedStyle(e, '::after').content);
    const blame = { firstRow: 0, lastRow: 8, nameRow: 0, initialHash: previous.hash,
      lines: [previous, previous, commit, commit, commit, previous, commit, added, previous, previous, previous] };
    await show(1);
    await page.waitForFunction(() => window.sent.some(m => m.action === 'summary'));
    assert.deepEqual((await requests()).map(m => m.action), ['summary', 'blame']);
    if (separate) await result('blame', blame);
    await result('summary', { name: 'check_fault', nameRow: 0, commit });
    if (!separate) await result('blame', blame);
    const summary = page.locator('.context .git-summary');
    const gitOrder = /ab872b3c.*J Lee.*2026.*Adjust current limit <trace>/;
    assert.equal(await summary.locator('.git-function').textContent(), 'check_fault');
    assert.match(await summary.textContent(), gitOrder);
    assert.match(await summary.getAttribute('title'), gitOrder);
    assert.equal(await page.locator('.relation .git-summary, .context trace').count(), 0);
    await page.mouse.move(4, 4);
    assert.match(await inline(0), gitOrder);
    assert.match(await inline(2), gitOrder);
    assert.equal(await inline(3), 'none', 'one annotation per contiguous edit');
    assert.equal(await inline(4), 'none');
    assert.match(await inline(6), /J Lee.*Adjust current/, 'same commit starts another group after unchanged code');
    assert.match(await inline(7), /Park.*Compare with limit/, 'adjacent commits keep distinct annotations');
    assert.deepEqual(await page.locator('.git-changed .line-number').allTextContents(), ['120', '121', '122', '124', '125']);
    assert.equal(await rows.nth(3).locator('.line-number').evaluate(e => getComputedStyle(e, '::after').width), '2px');
    const markerGap = i => rows.nth(i).evaluate(row => {
      const number = row.querySelector('.line-number');
      const bottom = number.getBoundingClientRect().bottom - parseFloat(getComputedStyle(number, '::after').bottom);
      return row.nextElementSibling.getBoundingClientRect().top - bottom;
    });
    assert.ok(await markerGap(2) <= 0, 'the marker spans a wrapped label within one commit');
    assert.ok(await markerGap(6) >= 0, 'the marker does not extend into a different commit');
    for (const index of [0, 2]) {
      const opacity = await rows.nth(index).evaluate(e => Number(getComputedStyle(e, '::after').opacity));
      assert.ok(opacity > 0 && opacity < 1, 'only the inline Git text is faded');
      assert.equal(await rows.nth(index).evaluate(e => getComputedStyle(e).opacity), '1');
    }
    assert.equal(await inline(5), 'none');
    assert.equal(await inline(1), 'none');
    assert.equal(await inline(8), 'none');
    assert.equal(await inline(10), 'none');
    assert.match(await rows.first().getAttribute('title'), /ab872b3c.*J Lee.*2026.*Adjust current.*\nLine · b50c2a24.*Kim.*2026.*Add fault check/);
    const line = rows.nth(2);
    assert.ok(await line.evaluate(e => parseFloat(getComputedStyle(e, '::after').width) > 0 && e.scrollWidth <= e.clientWidth));
    assert.ok(await line.evaluate(e => parseFloat(getComputedStyle(e, '::after').width) >= 240),
      'leave room for the subject after the hash, author and date');
    await page.locator('.context').screenshot({ path: 'output/playwright/context-git-inline-' + (separate ? 'separate' : 'combined') + '.png' });
    await rows.first().hover();
    assert.match(await inline(0), /J Lee.*Adjust current/);
    await rows.nth(3).hover();
    assert.equal(await inline(3), 'none');
    assert.match(await rows.nth(3).getAttribute('title'), gitOrder);
    await rows.nth(5).hover();
    assert.equal(await inline(5), 'none');
    assert.match(await rows.nth(5).getAttribute('title'), /Kim.*Add fault/);
    await rows.nth(10).hover();
    assert.match(await inline(10), /Kim.*Add fault/);
    assert.equal((await requests()).filter(m => m.action === 'blame').length, 1);
    assert.equal(await line.locator('.source').innerText(), source[2]);
    await line.locator('.source').click();
    assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'navigateContext' && m.line === 119)));
    const history = page.getByRole('button', { name: 'History', exact: true });
    await history.click();
    assert.equal((await requests()).at(-1).action, 'history');
    await result('history', { offset: 0, commits: [commit], more: true });
    const latest = page.locator('.git-commit').first();
    assert.match(await latest.textContent(), gitOrder);
    assert.match(await latest.getAttribute('title'), gitOrder);
    for (const row of [summary, latest]) {
      const [id, author, date, subject] = await row.locator('span').evaluateAll(fields =>
        fields.map(field => field.getBoundingClientRect().toJSON()));
      assert.ok(id.right <= author.left && author.right <= date.left);
      assert.ok(separate ? subject.top >= date.bottom : date.right <= subject.left);
    }
    await page.getByRole('button', { name: 'Load older commits' }).click();
    assert.equal((await requests()).at(-1).offset, 1);
    await result('history', { offset: 1, commits: [previous], more: false });
    await page.locator('.git-commit').first().click();
    assert.equal((await requests()).at(-1).hash, commit.hash);
    await result('diff', { hash: commit.hash, patch: '@@ -118,4 +118,4 @@\n-    return current > 40;\n+    return current > 42;' });
    await result('diff', { hash: previous.hash, patch: 'stale patch' });
    assert.match(await page.locator('.git-diff').textContent(), /current > 42/);
    assert.ok(await page.locator('.context').evaluate(e => e.scrollWidth <= e.clientWidth && e.querySelector('.code').clientHeight > 0));
    await page.locator('.context').screenshot({ path: 'output/playwright/context-git-' + (separate ? 'separate' : 'combined') + '.png' });
    await history.click();
    assert.equal(await page.locator('.git-diff').isVisible(), false);
    await show(2);
    await result('summary', { name: 'stale', commit });
    assert.equal(await summary.count(), 0);
    const edited = { ...blame, gitId: 2, lines: [previous, previous, 'uncommitted', 'uncommitted', commit,
      previous, 'uncommitted', added, previous, previous, 'uncommitted'] };
    if (separate) await result('blame', edited);
    await result('summary', { gitId: 2, name: 'check_fault', nameRow: 0, commit });
    if (!separate) await result('blame', edited);
    assert.match(await summary.textContent(), gitOrder);
    assert.equal(await history.count(), 1);
    assert.match(await inline(0), gitOrder);
    assert.equal(await inline(2), '"Uncommitted"');
    assert.equal(await inline(3), 'none');
    assert.equal(await rows.nth(3).getAttribute('title'), 'Uncommitted');
    assert.match(await inline(4), gitOrder);
    assert.equal(await inline(6), '"Uncommitted"');
    assert.match(await inline(7), /Park.*Compare with limit/);
    assert.equal(await inline(10), 'none');
    await rows.nth(10).hover();
    assert.equal(await inline(10), '"Uncommitted"');
    await page.mouse.move(4, 4);
    await page.locator('.context').screenshot({ path: 'output/playwright/context-git-edited-' + (separate ? 'separate' : 'combined') + '.png' });
    await show(12);
    const renamed = { ...blame, gitId: 12, lines: ['uncommitted', ...blame.lines.slice(1)] };
    if (!separate) await result('blame', renamed);
    await result('summary', { gitId: 12, name: 'renamed', nameRow: 0, nameChanged: true, commit });
    if (separate) await result('blame', renamed);
    assert.equal(await inline(0), '"Uncommitted"');
    assert.match(await summary.textContent(), gitOrder);
    await show(13);
    await result('summary', { gitId: 13, name: 'added', nameRow: 0, nameChanged: true });
    await result('blame', { ...blame, gitId: 13, lines: source.map(() => 'uncommitted'), initialHash: undefined });
    assert.equal(await history.count(), 0);
    assert.equal(await inline(0), '"Uncommitted"');
    assert.equal(await page.locator('.git-inline').count(), 1);
    const signature = source.splice(0, 2, 'int', 'check_fault(int current) {');
    await show(15);
    await result('summary', { gitId: 15, name: 'check_fault', nameRow: 1, nameChanged: true });
    await result('blame', { ...blame, gitId: 15, nameRow: 1, lines: source.map(() => 'uncommitted'), initialHash: undefined });
    assert.equal(await page.locator('.git-inline').count(), 1, 'group a new multiline signature with its body');
    assert.equal(await inline(1), '"Uncommitted"');
    source.splice(0, 2, ...signature);
    await show(14);
    await result('summary', { gitId: 14, status: 'changed' });
    assert.match(await page.locator('.context').textContent(), /comparison unavailable/i);
    await show(3);
    await result('summary', { gitId: 3, status: 'missing' });
    assert.equal(await history.count(), 0);
    assert.equal(await rows.count(), source.length);
    await result('blame', blame);
    assert.equal(await inline(2), 'none');
    await show(9);
    await result('summary', { gitId: 9, name: 'check_fault', nameRow: 0, commit: previous });
    await result('blame', { ...blame, gitId: 9, lines: source.map(() => previous) });
    assert.equal(await page.locator('.git-changed').count(), 0);
    assert.equal(await page.locator('.git-inline').count(), 1, 'a new function only has its name annotation');
    const long = '    if (current > limit && is_enabled() && !is_timeout() && check_limits(channel, current)) {';
    source[2] = long;
    await show(7);
    await result('blame', { ...blame, gitId: 7 });
    await result('summary', { gitId: 7, nameRow: -1, name: 'check_fault', commit });
    assert.equal(await inline(0), 'none', 'unmodified lines stay quiet even if the function name is off screen');
    assert.ok(await line.evaluate(e => parseFloat(getComputedStyle(e, '::after').width) >= 120),
      'Long code still leaves readable space for the author and title');
    assert.equal(await line.locator('.source').innerText(), long);
    assert.ok(await page.locator('.code').evaluate(e => e.scrollWidth > e.clientWidth), 'long code can scroll');
    assert.equal(await page.locator('.context').evaluate(e => e.scrollWidth), await page.locator('.context').evaluate(e => e.clientWidth));
    await page.locator('.context').screenshot({ path: 'output/playwright/context-git-long-' + (separate ? 'separate' : 'combined') + '.png' });
    source.splice(0, source.length, ...Array(150).fill(long));
    await show(8, 'combined', 80);
    await result('summary', { gitId: 8, nameRow: -2, name: 'check_fault', commit });
    await result('blame', { gitId: 8, lines: source.map((_, i) => i % 2 ? added : commit),
      firstRow: -2, lastRow: 154, nameRow: -2, initialHash: previous.hash });
    assert.ok(await rows.nth(80).evaluate(e => {
      const line = e.getBoundingClientRect(), code = e.parentElement.getBoundingClientRect();
      return line.top >= code.top && line.bottom <= code.bottom;
    }), 'the selected line stays visible when annotations wrap');
    await show(4);
    await show(5);
    await page.waitForFunction(() => window.sent.some(m => m.gitId === 5 && m.action === 'summary'));
    assert.ok(!(await requests()).some(m => m.gitId === 4));
    if (!separate) {
      await show(6);
      await show(6, 'separate');
      await page.waitForTimeout(200);
      assert.ok(!(await requests()).some(m => m.gitId === 6));
      await show(6);
      await page.waitForFunction(() => window.sent.some(m => m.gitId === 6 && m.action === 'summary'));
    }
    const hide = hidden => page.locator('#app').evaluate((app, value) => { app.hidden = value; }, hidden);
    await hide(true);
    await show(10);
    await page.waitForTimeout(180);
    await show(11);
    await page.waitForTimeout(180);
    assert.ok(!(await requests()).some(m => m.gitId >= 10), 'no Git work while collapsed');
    await hide(false);
    await page.waitForFunction(() => window.sent.some(m => m.gitId === 11 && m.action === 'blame'));
    assert.deepEqual((await requests()).filter(m => m.gitId >= 10).map(m => [m.gitId, m.action]),
      [[11, 'summary'], [11, 'blame']], 'revealing a collapsed Context loads only the latest preview');
    assert.deepEqual(errors, []);
    await page.close();
    console.log('Context Git passed in ' + (separate ? 'Separate' : 'Combined'));
  }
} finally { await browser.close(); }
