import { chromium } from 'playwright';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { require as requireTs } from 'tsx/cjs/api';
const { nodePreviewId } = requireTs('../src/view-state.ts', import.meta.url);
const fixture = JSON.parse(await readFile('test-results/ui-fixture.json', 'utf8'));
const script = await readFile('dist/webview.js');
const css = await readFile('dist/webview.css');
const sprites = await readFile('dist/webview.salgu.svg');
const server = createServer((req, res) => {
  if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(script); }
  else if (req.url === '/app.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); }
  else if (req.url === '/webview.salgu.svg') { res.setHeader('Content-Type', 'image/svg+xml'); res.end(sprites); }
  else res.end(`<!doctype html><html lang="ko"><head><link rel="stylesheet" href="/app.css"></head><body data-view="${req.url === '/context' ? 'context' : 'relation'}"><div id="app"></div><script src="/app.js"></script></body></html>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const state = { graph: fixture.graph, candidates: [], status: 'Index ready', fileCount: 4, issues: [], mode: 'references', accessFilter: 'all', depth: 1, locked: false, skipInactive: true, calleeSort: 'name', contextLayout: 'combined', callGraphDirection: 'callers-left' };
  const mascotPage = await browser.newPage({ viewport: { width: 540, height: 320 } });
  await mascotPage.clock.install({ time: new Date(0) });
  await mascotPage.clock.pauseAt(new Date(60_000));
  await mascotPage.addInitScript(() => { window.sent = []; window.acquireVsCodeApi = () => ({ postMessage(message) { window.sent.push(message); } }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  await mascotPage.goto(url);
  // Publishing a graph or a Context preview must not steal keyboard focus.
  const evidencePage = await browser.newPage({ viewport: { width: 650, height: 310 } });
  await evidencePage.addInitScript(() => {
    window.sent = [];
    window.acquireVsCodeApi = () => ({ postMessage(message) { window.sent.push(message); } });
  });
  await evidencePage.goto(url);
  const showEvidence = evidence => evidencePage.evaluate(state => {
    window.dispatchEvent(new MessageEvent('message', { data: { type:'state', state } }));
  }, { ...state, evidence });
  const links = [0,1,2].map(i => ({key:10+i,role:'Condition',file:'demo.c',location:{...fixture.graph.root.location,line:30+i}}));
  const bar = evidencePage.locator('.answer-evidence');
  await showEvidence(links);
  assert.equal(await bar.locator('button').count(),3);
  await bar.locator('button').last().focus();
  await showEvidence(links);
  assert.equal(await bar.locator('button').last().evaluate(el=>el===document.activeElement),true);
  await evidencePage.keyboard.press('Enter');
  assert.deepEqual(await evidencePage.evaluate(()=>window.sent.find(x=>x.type==='openEvidence')), {type:'openEvidence',key:12});
  await showEvidence([]);
  assert.equal(await bar.isVisible(),false);
  await evidencePage.close();
  const mascot = mascotPage.locator('.idle-mascot');
  const cat = mascot.locator('.mascot-cat');
  const draw = (...values) => mascotPage.evaluate(values => {
    let index = 0;
    Math.random = () => values[Math.min(index++, values.length - 1)];
  }, values);
  const setAvailable = available => mascotPage.evaluate(available => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'mascotAvailability', available, enabled: true } }));
  }, available);
  const showGraph = graph => mascotPage.evaluate(state => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } }));
  }, { ...state, graph });
  const sceneDraw = index => (index + .5) / 40;
  const startScene = async (index, ...draws) => {
    await draw(0, sceneDraw(index), ...draws);
    await setAvailable(true);
    await mascotPage.clock.fastForward(180_000);
  };
  const assertSideExit = async scene => {
    const [start, middle, end] = await cat.evaluate(node => {
      const [movement] = node.getAnimations();
      movement.pause();
      const duration = movement.effect.getTiming().duration;
      const departure = movement.effect.getKeyframes().at(-2).offset;
      const panel = node.parentElement.getBoundingClientRect();
      return [departure, (departure + 1) / 2, 1].map(offset => {
        movement.currentTime = offset * duration;
        const cat = node.getBoundingClientRect();
        return { left: cat.left - panel.right, bottom: cat.bottom - panel.bottom };
      });
    });
    assert.ok(start.left < middle.left && middle.left < 0 && end.left >= 0, `${scene} leaves through the right side`);
    assert.equal(start.bottom, middle.bottom, `${scene} walks out at floor level`);
    assert.equal(middle.bottom, end.bottom, `${scene} clears the edge at floor level`);
  };
  assert.equal(await mascot.count(), 1, 'the Relation view has one mascot');
  assert.ok(await mascot.isHidden(), 'the mascot waits for the visible, focused view');
  await showGraph(fixture.graph);
  await draw(0, sceneDraw(0), .999999, sceneDraw(1), 0);
  await setAvailable(true);
  await mascotPage.clock.fastForward(5_000);
  await setAvailable(true);
  const mascotGraph = mascotPage.locator('.graph');
  const { x, y, height } = await mascotGraph.boundingBox();
  await mascotPage.mouse.move(x + 8, y + height - 8);
  await mascotPage.mouse.wheel(0, 60);
  await mascotPage.mouse.down();
  await mascotPage.mouse.move(x + 48, y + height - 24, { steps: 3 });
  assert.ok(await mascotGraph.evaluate(node => node.classList.contains('panning')));
  await mascotPage.mouse.up();
  await showGraph(fixture.variableGraphs.all);
  await mascotGraph.locator('.node-title[data-kind="variable"]').click();
  await showGraph(fixture.graph);
  const functionTitle = mascotGraph.locator('.node-title[data-kind="function"]').first();
  await functionTitle.scrollIntoViewIfNeeded();
  const titleBox = await functionTitle.boundingBox();
  await mascotPage.mouse.move(titleBox.x + titleBox.width / 4, titleBox.y + titleBox.height / 2);
  await mascotPage.mouse.down();
  await mascotPage.mouse.move(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2, { steps: 3 });
  await mascotPage.mouse.up();
  await mascotPage.clock.fastForward(174_999);
  assert.ok(await mascot.isHidden(), 'the first wait lasts at least 3 minutes');
  await mascotPage.clock.fastForward(1);
  assert.ok(await mascot.isVisible(), 'wheel, dragging over the graph or title, redraw and variable selection preserve the timer');
  assert.equal(await mascot.getAttribute('data-scene'), 'play');
  assert.match(await cat.evaluate(node => getComputedStyle(node).backgroundImage), /webview\.salgu\.svg/);
  const spriteSize = await cat.evaluate(async node => {
    const image = new Image();
    image.src = getComputedStyle(node).backgroundImage.slice(5, -2);
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  const distance = await cat.evaluate(node => {
    const [stroll] = node.getAnimations();
    stroll.pause();
    stroll.currentTime = 1000;
    const start = node.getBoundingClientRect().left;
    stroll.currentTime = 3000;
    return start - node.getBoundingClientRect().left;
  });
  assert.ok(distance > 10, 'the mascot crosses part of the panel');
  assert.equal(await mascot.evaluate(node => getComputedStyle(node).pointerEvents), 'none');
  await mascotPage.keyboard.press('Escape');
  const { x: salguX, y: salguY, width: salguWidth, height: salguHeight } = await cat.boundingBox();
  const clickTarget = await mascotPage.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className,
    [salguX + salguWidth / 2, salguY + salguHeight / 2]);
  assert.equal(clickTarget, 'mascot-cat', 'mouse clicks reach the visible cat');
  await mascotPage.mouse.click(salguX + salguWidth / 2, salguY + salguHeight / 2);
  const heart = mascot.locator('.mascot-heart');
  assert.ok(await heart.isVisible(), 'clicking Salgu shows a heart');
  assert.equal(await cat.evaluate(node => node.getAnimations()[0].playState), 'paused', 'Salgu holds still for the greeting');
  await heart.evaluate(node => node.getAnimations()[0].finish());
  await heart.waitFor({ state: 'hidden' });
  await assertSideExit('play');
  await cat.evaluate(node => node.getAnimations()[0].finish());
  await mascot.waitFor({ state: 'hidden' });
  await mascotPage.clock.fastForward(419_999);
  assert.ok(await mascot.isHidden(), 'the next random interval can last 7 minutes');
  await mascotPage.clock.fastForward(1);
  assert.ok(await mascot.isVisible(), 'the next scene plays without further input');
  assert.equal(await mascot.getAttribute('data-scene'), 'gaze');
  await cat.evaluate(node => node.getAnimations()[0].pause());
  await mascotPage.clock.fastForward(5_000);
  await draw(.5, sceneDraw(4), 0);
  await functionTitle.click();
  assert.ok(await mascot.isHidden(), 'clicking a function interrupts the current scene');
  await mascotPage.clock.fastForward(299_999);
  assert.ok(await mascot.isHidden(), 'clicking a function replaces the pending interval');
  await mascotPage.clock.fastForward(1);
  assert.ok(await mascot.isVisible(), 'the fresh interval starts at the function click');
  assert.equal(await mascot.getAttribute('data-scene'), 'expression');
  await setAvailable(false);
  await draw(0, sceneDraw(0));
  await setAvailable(true);
  await mascotPage.clock.fastForward(179_999);
  await setAvailable(false);
  await mascotPage.clock.fastForward(1);
  assert.ok(await mascot.isHidden(), 'losing availability cancels a pending scene');
  await startScene(0);
  assert.ok(await mascot.isVisible());
  await setAvailable(false);
  assert.ok(await mascot.isHidden(), 'losing availability interrupts the stroll');
  for (const [index, scene] of [[1, 'gaze'], [2, 'top'], [3, 'left'], [4, 'expression']]) {
    await startScene(index);
    assert.equal(await mascot.getAttribute('data-scene'), scene, 'the idle draw can select each scene');
    const motion = await cat.evaluate(node => {
      const [travel, ...expressions] = node.getAnimations();
      for (const animation of [travel, ...expressions]) animation.pause();
      const sample = time => {
        for (const animation of [travel, ...expressions]) animation.currentTime = time;
        const { left, top } = node.getBoundingClientRect();
        return { left, top, pose: getComputedStyle(node).backgroundPosition };
      };
      return [sample(0), sample(750), sample(1400)];
    });
    if (scene === 'gaze') {
      assert.deepEqual([motion[1].left, motion[1].top], [motion[2].left, motion[2].top], 'Salgu holds onto the sill');
      assert.notEqual(motion[1].pose, motion[2].pose, 'Salgu blinks while looking at the user');
    }
    if (scene === 'top') assert.ok(motion[1].top - motion[0].top > 10, 'Salgu enters from above');
    if (scene === 'left') {
      assert.ok(motion[1].left - motion[0].left > 10, 'Salgu enters from the left');
      assert.ok(await cat.evaluate(node => node.getBoundingClientRect().bottom <= node.parentElement.getBoundingClientRect().bottom),
        'the side peek keeps the lower ear and paw inside the panel');
    }
    if (scene === 'expression') assert.notEqual(motion[1].pose, motion[2].pose, 'Salgu changes expression');
    if (scene === 'gaze' || scene === 'expression') await assertSideExit(scene);
    await setAvailable(false);
    assert.equal(await cat.evaluate(node => node.getAnimations().length), 0, 'losing availability cancels the scene');
  }
  for (const width of [540, 390]) {
    await mascotPage.setViewportSize({ width, height: 320 });
    for (const [index, scene] of [[5, 'walk-right'], [6, 'walk-left']]) {
      await startScene(index);
      assert.equal(await mascot.getAttribute('data-scene'), scene);
      const [start, middle, end] = await cat.evaluate(node => {
        const [travel, steps] = node.getAnimations();
        travel.pause();
        steps.pause();
        const duration = travel.effect.getTiming().duration;
        const panel = node.parentElement.getBoundingClientRect();
        return [0, duration / 2, duration - 1].map(time => {
          travel.currentTime = steps.currentTime = time;
          const { left, right, bottom } = node.getBoundingClientRect();
          return {
            left: right <= panel.left + 1,
            right: left >= panel.right - 1,
            floor: Math.abs(bottom - panel.bottom) <= 1,
            pose: getComputedStyle(node).backgroundPosition,
          };
        });
      });
      assert.ok(start[scene === 'walk-right' ? 'left' : 'right']);
      assert.ok(end[scene === 'walk-right' ? 'right' : 'left']);
      assert.ok(!middle.left && !middle.right && middle.floor, 'walk stays on the sill');
      assert.ok(new Set([start.pose, middle.pose, end.pose]).size > 1, 'walk changes paw poses');
      await setAvailable(false);
    }
  }
  assert.deepEqual(spriteSize, [384, 672], 'old and new poses load from one packaged image');
  await startScene(7);
  assert.equal(await mascot.getAttribute('data-scene'), 'butterfly');
  const butterfly = mascot.locator('.mascot-butterfly');
  assert.ok(await butterfly.isVisible());
  const flight = await butterfly.evaluate(node => {
    const animations = node.getAnimations({ subtree: true });
    for (const animation of animations) animation.pause();
    return [900, 2820, 2880].map(time => {
      for (const animation of animations) animation.currentTime = time;
      const { left, top, width } = node.getBoundingClientRect();
      return { x: left + width / 2, y: top };
    });
  });
  assert.ok(flight[0].x - flight[1].x > 12 && flight[1].y - flight[0].y > 12,
    'the butterfly flies toward the paw');
  assert.deepEqual(flight[1], flight[2], 'flapping stays anchored at the paw during the catch');
  await assertSideExit('butterfly');
  await setAvailable(false);
  assert.equal(await butterfly.evaluate(node => node.getAnimations({ subtree: true }).length), 0, 'losing availability stops the butterfly');
  await startScene(8);
  assert.equal(await mascot.getAttribute('data-scene'), 'eat');
  const bites = await cat.evaluate(node => {
    const [, poses] = node.getAnimations();
    poses.pause();
    return [700, 1000, 1250, 3000].map(time => {
      poses.currentTime = time;
      return getComputedStyle(node).backgroundPosition;
    });
  });
  assert.equal(bites[0], bites[2], 'Salgu lifts its head between bites');
  assert.equal(new Set(bites).size, 3, 'waiting, biting and satisfied faces are distinct');
  await assertSideExit('eat');
  await setAvailable(false);
  for (const value of [0, .99]) {
    await startScene(9, value);
    assert.equal(await mascot.getAttribute('data-scene'), 'pop');
    const edges = await cat.evaluate(node => {
      const [travel] = node.getAnimations();
      travel.pause();
      const beat = travel.effect.getTiming().duration / 4;
      const panel = node.parentElement.getBoundingClientRect();
      return [0, 1, 2, 3].map(index => {
        travel.currentTime = (index + .36) * beat;
        const cat = node.getBoundingClientRect();
        const gaps = [cat.left - panel.left, panel.right - cat.right, cat.top - panel.top, panel.bottom - cat.bottom].map(Math.abs);
        travel.currentTime = (index + .88) * beat;
        const hidden = node.getBoundingClientRect();
        const edge = [hidden.right <= panel.left, hidden.left >= panel.right,
          hidden.bottom <= panel.top, hidden.top >= panel.bottom].indexOf(true);
        const height = Math.round((cat.top + cat.height / 2 - panel.top) / panel.height * 100);
        return { edge, gap: gaps[edge], height };
      });
    });
    assert.deepEqual(edges.map(({ edge }) => edge), value === 0 ? [0, 1, 2, 1] : [1, 2, 1, 0]);
    assert.ok(edges.every(({ gap }) => gap <= 2), 'each pop peeks through the same edge it hides behind');
    assert.deepEqual(edges.filter(({ edge }) => edge === 1).map(({ height }) => height).sort(), [44, 82],
      'the two right-edge peeks include the lower spot that replaced the bottom peek');
    await setAvailable(false);
  }
  const dailyScenes = ['yawn', 'doze', 'nap', 'stretch', 'groom', 'scratch', 'drink', 'tilt', 'wag', 'roll'];
  const breathingSamples = { yawn: [1350, 1850], doze: [970, 1310], nap: [1640, 2160] };
  for (const [index, scene] of dailyScenes.entries()) {
    await startScene(10 + index);
    assert.equal(await mascot.getAttribute('data-scene'), scene, 'the idle draw can select each daily scene');
    assert.ok(await mascot.isVisible());
    const poseCount = await cat.evaluate(node => {
      const [, poses] = node.getAnimations();
      return new Set(poses.effect.getKeyframes().map(frame => frame.backgroundPosition)).size;
    });
    assert.ok(poseCount > 1, `${scene} changes poses while Salgu is on screen`);
    if (breathingSamples[scene]) {
      const [first, second] = await cat.evaluate((node, times) => {
        const animations = node.getAnimations();
        for (const animation of animations) animation.pause();
        return times.map(time => {
          for (const animation of animations) animation.currentTime = time;
          const { transform, backgroundPosition } = getComputedStyle(node);
          return { transform, backgroundPosition, bottom: node.getBoundingClientRect().bottom };
        });
      }, breathingSamples[scene]);
      assert.equal(first.backgroundPosition, second.backgroundPosition, `${scene} samples the same pose`);
      assert.notEqual(first.transform, second.transform, `${scene} moves during the pose`);
      if (scene === 'nap') assert.ok(Math.abs(first.bottom - second.bottom) < .1, 'Salgu breathes with its paws on the sill');
    }
    await assertSideExit(scene);
    await cat.evaluate(node => node.getAnimations()[0].finish());
    await mascot.waitFor({ state: 'hidden' });
    assert.equal(await cat.evaluate(node => node.getAnimations().length), 0, `${scene} stops animating when it ends`);
    await setAvailable(false);
  }
  const extraScenes = ['wake-up', 'tiptoe', 'pounce', 'backstep', 'turn-around', 'double-take', 'slow-blink', 'paw-wave', 'face-wash', 'listen',
    'sniff', 'tail-flick', 'crouch', 'startle', 'morning-stretch', 'dream-twitch', 'belly-stretch', 'small-hop', 'shake-off', 'chase-tail'];
  for (const [index, scene] of extraScenes.entries()) {
    await startScene(20 + index);
    assert.equal(await mascot.getAttribute('data-scene'), scene);
    assert.ok(await cat.evaluate(node => {
      const [movement, poses] = node.getAnimations();
      const travel = movement.effect.getKeyframes();
      const action = poses.effect.getKeyframes().filter(frame => frame.offset >= travel[1].offset && frame.offset < travel.at(-2).offset);
      return new Set(action.map(frame => frame.backgroundPosition)).size > 2;
    }), `${scene} changes poses`);
    await assertSideExit(scene);
    await setAvailable(false);
  }
  await startScene(1);
  await cat.evaluate(node => {
    const movement = node.getAnimations()[0];
    movement.pause();
    movement.currentTime = 800;
  });
  await mascotPage.getByRole('button', { name: 'Say hello to Salgu' }).press('Enter');
  assert.ok(await heart.isVisible(), 'the keyboard can greet Salgu');
  await setAvailable(false);
  assert.ok(await mascot.isHidden());
  assert.equal(await heart.evaluate(node => node.getAnimations().length), 0, 'losing availability cancels the greeting');
  const setVSCodeReduceMotion = reduce => mascotPage.evaluate(reduce => {
    document.body.classList.toggle('vscode-reduce-motion', reduce);
  }, reduce);
  await startScene(1);
  assert.ok(await mascot.isVisible());
  const scrollAfterFocus = await cat.evaluate(node => {
    const [movement] = node.getAnimations();
    movement.pause();
    movement.currentTime = 0;
    node.focus();
    const scroll = node.parentElement.scrollLeft;
    node.blur();
    return scroll;
  });
  assert.equal(scrollAfterFocus, 0, 'focusing Salgu outside the edge does not scroll the mascot layer');
  await setVSCodeReduceMotion(true);
  assert.ok(await mascot.isHidden());
  assert.equal(await cat.evaluate(node => node.getAnimations().length), 0, 'VS Code reduced motion stops an active scene');
  await mascotPage.clock.fastForward(420_000);
  await draw(0, sceneDraw(1), 0);
  await setVSCodeReduceMotion(false);
  await mascotPage.clock.fastForward(179_999);
  assert.ok(await mascot.isHidden(), 'disabling VS Code reduced motion starts a fresh wait');
  await mascotPage.clock.fastForward(1);
  assert.ok(await mascot.isVisible(), 'Salgu resumes after a fresh wait without moving focus');
  await setAvailable(false);
  await mascotPage.emulateMedia({ reducedMotion: 'reduce' });
  await startScene(0);
  assert.ok(await mascot.isHidden(), 'reduced motion suppresses the stroll');
  const post = data => mascotPage.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), data);
  const ask = mascotPage.getByRole('button', { name: 'Code Guide', exact: true });
  const guide = mascotPage.getByRole('dialog', { name: 'Code Guide', exact: true });
  const clickQuestion = name => guide.getByRole('button', { name }).click({ timeout: 2000 });
  const lastMessage = () => mascotPage.evaluate(() => window.sent.at(-1));
  const settings = { type: 'mascotAvailability', enabled: true, available: true, automatic: false, guide: true };
  await post(settings);
  assert.ok(await ask.isVisible(), 'the static guide is accessible with reduced motion');
  await mascotPage.emulateMedia({ reducedMotion: 'no-preference' });
  await mascotPage.clock.fastForward(420_000);
  assert.ok(await mascot.isHidden(), 'on-demand mode waits for the user');
  await showGraph({ ...fixture.graph, root: { ...fixture.graph.root, name: 'long_symbol_name_'.repeat(8) } });
  assert.ok(await ask.evaluate(button => button.getBoundingClientRect().right <= button.parentElement.getBoundingClientRect().right),
    'a long symbol name does not push Code Guide out of the header');
  await showGraph(fixture.graph);
  await ask.press('Enter');
  assert.ok(await guide.isVisible());
  assert.equal(await ask.innerText(), 'Code Guide');
  assert.ok(await ask.locator('svg[aria-hidden="true"]').isVisible(), 'the guide button displays a relation icon');
  assert.equal(await guide.getAttribute('lang'), 'en');
  assert.ok(await guide.getByRole('button', { name: 'Close' }).isVisible());
  assert.match(await guide.innerText(), /What would you like to know/);
  await clickQuestion('Who calls this function?');
  const request = await lastMessage();
  assert.deepEqual(request, { type: 'salguQuery', rootId: fixture.graph.root.symbolId, question: 'callers', requestId: request.requestId });
  const result = { ...request, type: 'salguResult', items: [{ name: 'control_task', path: 'control.c', line: 8, candidate: true }], truncated: true };
  await post({ ...result, requestId: request.requestId - 1 });
  assert.doesNotMatch(await guide.innerText(), /control_task/);
  await post(result);
  assert.match(await guide.locator('[role=status]').innerText(), /Call sites · 1 result \(1 candidate\)/);
  assert.match(await guide.innerText(), /Showing partial results/);
  await clickQuestion(/control_task/);
  assert.deepEqual(await lastMessage(), { type: 'salguOpen', rootId: request.rootId, requestId: request.requestId, index: 0 });
  await ask.click();
  await clickQuestion('Where is it defined?');
  await clickQuestion(/fault.c/);
  assert.deepEqual(await lastMessage(), { type: 'open', id: request.rootId });
  await showGraph(fixture.variableGraphs.all);
  await ask.click();
  await clickQuestion('Where is it written?');
  assert.equal((await lastMessage()).question, 'write');
  const write = await lastMessage();
  await post({ ...result, requestId: write.requestId, rootId: write.rootId });
  assert.match(await guide.innerText(), /control_task/);
  await post({ ...write, type: 'salguResult', items: [], unavailable: true, truncated: false });
  assert.match(await guide.innerText(), /Results are unavailable/);
  assert.doesNotMatch(await guide.innerText(), /control_task/);
  await showGraph(fixture.graph);
  await post(result);
  assert.ok(await guide.isHidden(), 'a changed root dismisses stale answers');
  const callback = fixture.callback;
  await post({ type: 'state', state: { ...state, graph: undefined, callback: { ...callback, targets: [...callback.targets, { ...callback.targets[0], id: 'ai-only', name: 'ai_only' }] } } });
  await ask.click();
  await clickQuestion('What could this call?');
  assert.doesNotMatch(await guide.innerText(), /ai_only/);
  await clickQuestion(/callback_target/);
  assert.deepEqual(await lastMessage(), { type: 'choose', id: callback.targets[0].id });
  await showGraph(undefined);
  await ask.click();
  await clickQuestion('What’s the analysis status?');
  assert.match(await guide.innerText(), /Index ready/);
  assert.match(await guide.innerText(), /4 files · 0 issues/);
  await mascotPage.keyboard.press('Escape');
  assert.ok(await guide.isHidden());
  await ask.click();
  await post({ ...settings, guide: false });
  assert.ok(await guide.isHidden() && await ask.isHidden());
  await showGraph(fixture.graph);
  await draw(0, sceneDraw(1));
  await post({ ...settings, automatic: true });
  await mascotPage.clock.fastForward(180_000);
  await cat.press('Enter');
  assert.ok(await heart.isVisible() && await guide.isVisible(), 'the animated cat opens the same code guide when enabled');
  await post({ ...settings, enabled: false, automatic: true });
  assert.ok(await ask.isVisible() && await guide.isVisible(), 'disabling Salgu keeps the Code Guide available and open');
  await mascotPage.clock.fastForward(420_000);
  assert.ok(await mascot.isHidden(), 'disabled Salgu does not return on the automatic schedule');
  await post({ ...settings, enabled: false, available: false });
  assert.ok(await ask.isVisible() && await guide.isHidden(), 'losing focus closes the guide while keeping its button');
  assert.ok(await mascotPage.evaluate(() => window.sent.every(m =>
    ['ready', 'preview', 'requestCallSite', 'selectNode', 'salguQuery', 'salguOpen', 'open', 'choose'].includes(m.type))), 'no AI or graph mode messages');
  await mascotPage.goto(`${url}/context`);
  assert.equal(await mascot.count(), 0, 'the separate Context view does not create a second mascot');
  await mascotPage.close();

  const page = await browser.newPage({ viewport: { width: 1450, height: 700 }, colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  const items = new Map();
  const definitions = new Set();
  function collect(node) {
    if (node.symbolId) items.set(node.symbolId, node.location);
    if (node.symbolId && node.definition) definitions.add(node.symbolId);
    for (const candidate of node.definitionCandidates ?? []) {
      items.set(candidate.id, candidate.location);
      if (candidate.definition) definitions.add(candidate.id);
    }
    for (const site of node.sites) {
      items.set(site.id, site.location);
      site.inference?.evidence.forEach((frame, i) => items.set(site.id + ':evidence:' + i, frame.location));
    }
    node.children.forEach(collect);
  }
  collect(fixture.expandedGraph.root);
  collect(fixture.grouped.expanded.root);
  collect(fixture.grouped.contexts.root);
  collect(fixture.grouped.calleesExpanded.root);
  collect(fixture.grouped.argument.root);
  collect(fixture.variableGraphs.all.root);
  collect(fixture.calleeGraph.root);
  collect(fixture.memberGraph.root);
  collect(fixture.macroGraph.root);
  collect(fixture.pointerGraph.root);
  collect(fixture.aiGraph.root);
  collect(fixture.aiUnresolvedGraph.root);
  collect(fixture.registrationGraph.root);
  collect(fixture.evaluationGraph.root);
  collect(fixture.argumentGraph.root);
  collect(fixture.argumentBothGraph.root); fixture.argumentBothGraph.callers.forEach(collect);
  collect(fixture.navigation.both.root);
  fixture.navigation.both.callers.forEach(collect);
  collect(fixture.navigation.bothExpanded.root);
  fixture.navigation.bothExpanded.callers.forEach(collect);
  function preview(id) {
    const location = items.get(id);
    const file = fixture.files.find(f => f.uri === location.uri);
    state.context = { location, text: file.text, tokens: file.tokens, firstLine: 0, path: file.uri.split('/').pop(), label: 'Preview' };
  }
  preview(fixture.graph.root.symbolId);
  let searchReady = true, includeVariableMatch = true;
  await page.exposeFunction('bridge', async message => {
    if (message.type === 'requestCallSite') {
      const location = items.get(message.id);
      const file = fixture.files.find(f => f.uri === location?.uri);
      const lines = file?.text.trimEnd().split('\n') ?? [];
      const firstLine = Math.max(0, Math.min(lines.length - 7, (location?.line ?? 0) - (definitions.has(message.id) ? 0 : 3)));
      const preview = file && { firstLine, line: location.line, column: location.column,
        text: lines.slice(firstLine, firstLine + 7).join('\n') };
      await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })),
        { type: 'callSitePreview', requestId: message.requestId, preview });
      return;
    }
    if (message.type === 'previewJourney') {
      state.journeyIndex = message.index;
      preview(message.id);
    }
    if (message.type === 'searchSymbols') {
      const results = searchReady && message.query === 'count' ? [
        { id: 'function', name: 'count', kind: 'function', definition: false, path: 'src/task.c', line: 3 },
        ...(includeVariableMatch ? [{ id: 'variable', name: 'counter', kind: 'variable', definition: true, path: 'src/state.c', line: 6 }] : []),
      ] : [];
      await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })),
        { type: 'symbolSearchResults', requestId: message.requestId, results });
    }
    if (message.type === 'preview') preview(message.id);
    if (message.type === 'selectNode') {
      const find = node => node.key === message.key ? node : node.children.map(find).find(Boolean);
      const node = find(state.graph.root) ?? state.graph.callers?.map(find).find(Boolean);
      if (state.graph === fixture.navigation.bothExpanded && node.name === 'alpha') {
        state.journey = [steps[0], steps[3]];
        state.journeyIndex = 1;
      }
      preview(nodePreviewId(node));
      if (node.name === 'control_task') state.graph = fixture.expandedGraph;
      if (node.name === 'apply' && state.graph === fixture.grouped.initial) state.graph = fixture.grouped.expanded;
      if (node.name === 'set_level' && state.graph === fixture.grouped.callees) state.graph = fixture.grouped.calleesExpanded;
      if (node.name === 'entry') state.graph = fixture.navigation.bothExpanded;
    }
    if (message.type === 'expand') state.graph = fixture.expandedGraph;
    if (message.type === 'collapse') state.graph = fixture.graph;
    if (message.type === 'lock') state.locked = !state.locked;
    if (message.type === 'depth') state.depth = message.value;
    if (message.type === 'access') { state.accessFilter = message.value; state.graph = fixture.variableGraphs[message.value]; }
    if (message.type === 'mode') { state.mode = message.value; state.graph = message.value === 'both' ? fixture.navigation.both : message.value === 'callees' ? fixture.calleeGraph : fixture.graph; }
    await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })),
      { type: 'state', state, revealContext: message.type === 'previewJourney' });
  });
  async function configure(preferences) {
    Object.assign(state, preferences);
    if (preferences.calleeSort && state.mode === 'callees') state.graph = fixture.navigation[preferences.calleeSort];
    await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  }
  await page.addInitScript(() => {
    window.sent = [];
    window.pendingBridge = 0;
    window.acquireVsCodeApi = () => ({ postMessage(message) {
      window.sent.push(message); window.pendingBridge++;
      void window.bridge(message).finally(() => window.pendingBridge--);
    } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('[data-node-name="check_fault"]').waitFor({ timeout: 3000 });
  const sourcePopup = page.locator('.node-details');
  const sourceLines = sourcePopup.locator('.site-line');
  const sourceTarget = sourcePopup.locator('.call-line');
  await page.locator('.graph > .branch > .node > .node-title').hover();
  await sourcePopup.waitFor({ state: 'visible', timeout: 2000 });
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await sourceLines.count(), 7, 'root function hover shows seven lines without any call sites');
  assert.match(await sourceTarget.textContent(), /void check_fault\(int value\)/);
  await page.keyboard.press('Escape');
  await page.locator('.node-title[data-kind=function] .symbol-icon[data-form=declaration]').first().locator('..').press('Space');
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await sourceTarget.textContent(), /check_fault\(int value\);/, 'a declaration previews its own source');
  await page.keyboard.press('Escape');
  await configure({ graph: fixture.grouped.initial, mode: 'callers' });
  const connector = node => node.evaluate(card => {
    const tip = getComputedStyle(card, '::before'), line = getComputedStyle(card.parentElement, '::after');
    return { direction: tip.content === 'none' ? 0 : new DOMMatrix(tip.transform).a,
      style: line.borderTopStyle, color: line.borderTopColor, width: parseFloat(line.borderTopWidth) };
  });
  const groupedCaller = page.locator('[data-node-name="apply"] .node-title');
  const groupedDetails = page.getByRole('dialog', { name: 'Symbol details' });
  const journey = page.getByRole('navigation', { name: 'Call journey' });
  const { root: pivot, callers: [entry] } = fixture.navigation.bothExpanded;
  const alpha = pivot.children.find(node => node.name === 'alpha');
  const steps = [pivot, entry, pivot, alpha, alpha.children[0]].map(({ name, key, symbolId, location }) =>
    ({ name, key, id: symbolId, location }));
  await configure({ graph: fixture.navigation.bothExpanded, mode: 'both' });
  const firstVisit = page.locator('[data-node-name="alpha"] .node-title');
  const initialY = (await firstVisit.boundingBox()).y;
  await firstVisit.dblclick({ delay: 110 });
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.ok(await journey.isVisible());
  assert.deepEqual(await page.evaluate(() => window.sent.filter(m => m.type === 'open').map(m => m.id)),
    [alpha.sites[0].id], 'the first double-click opens the original target as the journey appears');
  assert.equal((await firstVisit.boundingBox()).y, initialY, 'the journey keeps the first row under the pointer');
  assert.equal((await connector(page.locator('[data-node-name="alpha"]'))).width, 4,
    'the active call keeps its journey highlight under the pointer');
  await configure({ graph: fixture.navigation.bothExpanded, mode: 'both', journey: steps, journeyIndex: 4 });
  assert.deepEqual(await journey.getByRole('button').allTextContents(), ['pivot', 'entry', 'pivot', 'alpha', 'nav_leaf']);
  assert.equal(await journey.locator('[aria-current=step]').textContent(), 'nav_leaf');
  for (const side of ['callees-left', 'callers-left']) {
    await configure({ callGraphDirection: side });
    for (const name of ['entry', 'alpha', 'nav_leaf']) {
      const link = await connector(page.locator(`[data-node-name="${name}"]`));
      assert.ok(link.width >= 4, 'every traversed connector stays emphasized');
      assert.equal(link.direction, side === 'callees-left' ? -1 : 1);
    }
    assert.equal((await connector(page.locator('[data-node-name="zulu"]'))).width, 2);
    assert.equal((await connector(page.locator('[data-node-name="launch"]'))).width, 2);
  }
  await journey.getByRole('button', { name: 'entry', exact: true }).press('Enter');
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(state.context.location.start, entry.location.start);
  assert.equal(await journey.locator('[aria-current=step]').textContent(), 'entry');
  assert.equal(await journey.getByRole('button').count(), 5);
  await page.screenshot({ path: 'output/playwright/call-journey.png' });
  await configure({ graph: fixture.grouped.initial, mode: 'callers', journey: undefined, journeyIndex: undefined });
  assert.ok(await journey.isHidden());
  assert.equal(await groupedCaller.count(), 1);
  assert.equal((await connector(page.locator('[data-node-name="apply"]'))).direction, -1, 'caller points toward its parent');
  assert.match(await groupedCaller.textContent(), /×2/);
  assert.match(await groupedCaller.textContent(), /2 candidates/);
  assert.equal(await groupedCaller.getAttribute('data-preview'), fixture.grouped.initial.root.children[0].sites[0].id);
  await groupedCaller.click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await groupedDetails.isVisible(), true, 'click opens sites immediately and expansion preserves them');
  assert.equal(await groupedDetails.locator('.detail-kind').textContent(), '2 caller definitions');
  assert.match(await page.locator('[data-node-name="config"] .node-title').textContent(), /×2/);
  const locations = groupedDetails.locator('.site[data-site]');
  assert.equal(await locations.count(), 2);
  assert.match(await locations.first().textContent(), /product\/data.c:2:5/);
  assert.match(await locations.last().textContent(), /copy\/data.c:2:5/);
  assert.equal(await locations.last().locator('.detail-path').textContent(), 'copy/data.c');
  assert.equal(await locations.last().getAttribute('title'), 'file:///demo/copy/data.c');
  await locations.last().hover();
  await groupedDetails.getByRole('button', { name: 'Definition', exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await sourcePopup.locator('.site-preview').textContent(), /copy/, 'Definition follows the hovered caller');
  assert.equal(await sourcePopup.locator('.source-location').textContent(), 'copy/data.c:1');
  await groupedDetails.getByRole('button', { name: 'product/data.c:1', exact: true }).hover();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await sourceTarget.textContent(), /static void apply/);
  assert.match(await sourcePopup.locator('.site-preview').textContent(), /product/, 'hover previews the exact grouped definition');
  await locations.last().click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await page.locator('.code-line.highlight').textContent(), /copy/);
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/grouped-callers.png' });
  await locations.last().dblclick();
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id),
    fixture.grouped.initial.root.children[0].sites[1].id);
  await groupedDetails.getByRole('button', { name: 'copy/data.c:1', exact: true }).click();
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id),
    fixture.grouped.initial.root.children[0].definitionCandidates[1].id);
  await groupedCaller.click();
  await page.keyboard.press('Escape');
  assert.ok(await groupedDetails.isHidden());
  await configure({ graph: fixture.grouped.contexts });
  await groupedCaller.click();
  assert.equal(await locations.count(), 2);
  assert.notEqual(await locations.first().textContent(), await locations.last().textContent(), 'two contexts at one position are distinguishable');
  await locations.last().click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(state.context.location.context, 'unit2');
  await groupedDetails.getByRole('button', { name: 'Definition', exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'requestCallSite').at(-1).id),
    fixture.grouped.contexts.root.children[0].definitionCandidates.find(c => c.location.context === 'unit2').id);
  assert.equal(await groupedDetails.locator('.site.selected').count(), 1, 'the clicked context is highlighted');
  assert.ok(await locations.last().evaluate(n => n.classList.contains('selected')));
  await page.keyboard.press('Escape');
  await configure({ graph: fixture.grouped.callees, mode: 'callees' });
  const groupedCallee = page.locator('[data-node-name="set_level"] .node-title');
  assert.equal(await groupedCallee.count(), 1);
  assert.doesNotMatch(await groupedCallee.textContent(), /×2/, 'two candidates share one call site');
  assert.match(await groupedCallee.getAttribute('aria-label'), /2 candidates/);
  await groupedCallee.getByText('2 candidates', { exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.ok(await groupedDetails.isVisible(), 'click opens candidates immediately and expansion preserves them');
  assert.equal(await page.locator('[data-node-name="product_write"], [data-node-name="copy_write"]').count(), 2);
  assert.equal(await groupedDetails.locator('.detail-kind').textContent(), '2 callee definitions');
  assert.equal(await locations.count(), 1);
  assert.match(await page.locator('.code-line.highlight').textContent(), /set_level\(\)/);
  assert.match(await groupedDetails.textContent(), /Open definition.*product\/driver\.c:2.*USE_PRODUCT.*copy\/driver\.c:2.*USE_COPY/);
  await page.screenshot({ path: 'output/playwright/grouped-callees.png' });
  await groupedDetails.getByRole('button', { name: 'copy/driver.c:2', exact: true }).click();
  const level = fixture.grouped.callees.root.children.find(node => node.name === 'set_level');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id), level.definitionCandidates[1].id);
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).key), level.key);
  const getter = page.locator('[data-node-name^="get_driver_"] .node-title');
  assert.ok(await getter.locator('.symbol-name').evaluate(n => n.scrollWidth > n.clientWidth));
  assert.ok(await getter.evaluate(n => n.scrollWidth <= n.clientWidth), 'candidate count fits beside the truncated name');
  await getter.getByText('2 candidates', { exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await groupedDetails.locator('.detail-name').textContent(), await getter.locator('.symbol-name').textContent());
  assert.equal(await groupedDetails.locator('.detail-kind').textContent(), '2 callee declarations');
  assert.match(await groupedDetails.textContent(), /Open declaration.*product\/driver\.c:4.*copy\/driver\.c:4/);
  await page.screenshot({ path: 'output/playwright/grouped-declarations.png' });
  assert.doesNotMatch(await groupedDetails.textContent(), /multiple definitions/);
  await page.keyboard.press('Escape');
  for (const [mode, graph] of [['callees', fixture.grouped.argument], ['both', fixture.grouped.argumentBoth]]) {
    await configure({ graph, mode });
    await groupedCallee.click();
    await page.waitForFunction(() => window.pendingBridge === 0);
    assert.equal(await groupedDetails.locator('.detail-kind').textContent(), '2 callee definitions');
    assert.equal(await groupedDetails.locator('[data-kind="argument"]').count(), 1);
    await page.keyboard.press('Escape');
  }
  await page.mouse.move(10, 10);
  preview(fixture.graph.root.symbolId);
  await configure({ graph: fixture.graph, mode: 'references' });
  const mapPath = 'file:///p/m7/out/ebsc.map';
  const mapStatus = { mode:'auto', active:mapPath, linkedSources:7, linkedSymbols:12, compiledSources:9, includedHeaders:15, verificationIssue:'Stale dependency files', files:[{uri:mapPath, path:'m7/out/ebsc.map', detail:'14 linked symbols', valid:true}] };
  await configure({ linkMaps:mapStatus, buildMatch:'ebsc.map · 4 definitions → 1 linked', buildStatus:{
    label:'build_ebsc.sh',state:'partial',candidates:2,resolved:0,unresolved:0,usable:0,reason:'Dynamic shell expression',selected:true,
    script:{name:'./build_ebsc.sh',arguments:1,matched:false} } });
  const build = page.locator('footer .build-button');
  assert.equal(await build.count(),1,'build status is visible without hovering');
  assert.match(await build.textContent(),/ebsc.map/);
  assert.match(await page.locator('.build-match').textContent(),/4 definitions/);
  await build.click();
  const buildPanel = page.getByRole('dialog',{ name:'Build configuration' });
  assert.ok(await buildPanel.isVisible());
  assert.match(await buildPanel.textContent(),/No compile commands/i);
  assert.match(await buildPanel.textContent(),/7 verified sources · 12 linked symbols/);
  assert.match(await buildPanel.textContent(),/9 compiled C files · 15 included headers/);
  assert.match(await buildPanel.textContent(),/Stale dependency files/);
  assert.match(await buildPanel.textContent(),/Dynamic shell expression/);
  assert.match(await buildPanel.textContent(),/m7\/out\/ebsc.map/);
  assert.equal(await page.evaluate(()=>window.sent.some(m=>m.type==='selectBuildConfiguration')),false);
  assert.match(await buildPanel.textContent(),/build_ebsc\.sh · 1 argument/);
  assert.match(await buildPanel.textContent(),/Using workspace files/);
  await configure({buildStatus:{label:'build_ebsc.sh',state:'partial',selected:true,candidates:2,resolved:0,unresolved:0,
    navigation:'Selected MAP · Navigation only · 551 files · 1 blocked by Include/Exclude · Compiler options unverified',
    script:{name:'./build_ebsc.sh',arguments:1,matched:false}}});
  assert.match(await buildPanel.textContent(),/Navigation only · 551 files · 1 blocked/);
  assert.doesNotMatch(await buildPanel.textContent(),/Using verified inputs|Using workspace files/);
  const editScript = buildPanel.getByRole('button',{ name:'Edit script arguments…' });
  await editScript.click();
  assert.equal(await buildPanel.isVisible(),false);
  assert.equal(await page.evaluate(()=>window.sent.filter(m=>m.type==='editBuildScriptArguments').length),1);
  await build.click();
  await buildPanel.getByRole('button',{ name:'Manage Build Index…' }).click({timeout:2500});
  assert.equal(await page.evaluate(()=>window.sent.filter(m=>m.type==='manageBuildIndex').length),1);
  await build.click();
  await buildPanel.getByRole('button',{ name:'Show observed inputs' }).click();
  assert.equal(await page.evaluate(()=>window.sent.filter(m=>m.type==='showBuildInputs').length),1);
  await build.click();
  await configure({buildStatus:{label:'commands.log',state:'partial',candidates:2,resolved:1,unresolved:3,usable:3,selected:true}});
  assert.equal(await editScript.count(),0);
  assert.match(await buildPanel.textContent(),/4 extracted · 3 usable/);
  assert.doesNotMatch(await buildPanel.textContent(),/Dynamic shell expression/);
  await configure({buildStatus:{label:'No build selected · 22 found',state:'ready',candidates:22,resolved:0,unresolved:0}});
  assert.doesNotMatch(await buildPanel.textContent(),/No build selected/);
  assert.match(await buildPanel.textContent(),/22/);
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/build-configuration.png' });
  await configure({buildStatus:{label:'No build selected · 22 found · Discovery incomplete',state:'partial',candidates:22,resolved:0,unresolved:0}});
  assert.doesNotMatch(await buildPanel.textContent(),/No build selected/);
  assert.match(await buildPanel.textContent(),/Discovery incomplete/);
  await configure({linkMaps:{mode:mapPath,files:[],message:'Selected MAP unavailable.'},buildMatch:undefined});
  assert.match(await build.textContent(),/MAP unavailable/);
  await page.setViewportSize({width:480,height:290});
  await configure({linkMaps:{mode:'auto',files:[...mapStatus.files,{uri:'file:///p/dev.map',path:'dev.map',valid:true,detail:'42 linked symbols'}]}, buildMatch:undefined});
  assert.ok(await buildPanel.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await buildPanel.getByRole('button',{name:'Apply',exact:true}).first().click();
  assert.ok(await page.evaluate(uri=>window.sent.some(m=>m.type==='selectLinkMap' && m.value===uri),mapPath));
  await buildPanel.getByRole('button',{name:'Rescan'}).click();
  assert.ok(await page.evaluate(()=>window.sent.some(m=>m.type==='rescanLinkMaps')));
  await page.keyboard.press('Escape');
  assert.ok(await buildPanel.isHidden());
  await page.setViewportSize({width:1450,height:700});
  await configure({linkMaps:undefined,buildStatus:undefined});
  const search = page.getByRole('combobox', { name: 'Search symbols', exact: true });
  const searchResults = page.locator('.symbol-search-popup');
  assert.ok(await searchResults.isHidden(), 'only the input is visible before typing');
  assert.equal(await page.getByRole('button', { name: 'Search symbols', exact: true }).count(), 0);
  const help = page.getByRole('button', { name: 'Help · 사용법', exact: true });
  for (const width of [320, 390, 520, 760, 1450]) {
    await page.setViewportSize({ width, height: 700 });
    const box = await search.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y < 20, `${width}px: search is visible in the first row`);
    const panes = await page.locator('.panes').boundingBox();
    await search.fill('count');
    await page.getByRole('option', { name: /counter.*Variable/ }).waitFor();
    const list = await searchResults.boundingBox();
    assert.ok(list.y >= box.y + box.height && list.x >= 0 && list.x + list.width <= width);
    assert.deepEqual(await page.locator('.panes').boundingBox(), panes, 'results do not resize the panes');
    await search.press('Escape');
    assert.ok(await searchResults.isHidden() && await search.isVisible());
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    await search.fill('');
  }
  await page.locator('[data-node-name="control_task"]').hover();
  await groupedDetails.waitFor({ state: 'visible', timeout: 1500 });
  await search.fill('count');
  await page.getByRole('option', { name: /counter.*Variable definition.*state.c:7/ }).waitFor();
  assert.ok(await groupedDetails.isHidden(), 'search dismisses graph hints');
  await page.mouse.move(0, 0);
  assert.ok(await page.getByRole('option', { name: /count.*Function declaration.*task.c:4/ }).isVisible());
  await page.screenshot({ path: 'output/playwright/symbol-search.png' });
  await search.press('ArrowDown');
  await search.press('Enter');
  await page.waitForFunction(() => window.sent.some(m => m.type === 'openSearchSymbol' && m.id === 'variable'));
  assert.ok(await searchResults.isHidden() && await search.isVisible(), 'choosing a symbol closes only the list');
  await search.click();
  assert.equal(await search.inputValue(), 'count', 'reopening search refreshes the previous query');
  const functionMatch = page.getByRole('option', { name: /count.*Function.*task.c:4/ });
  await functionMatch.waitFor();
  await page.setViewportSize({ width: 900, height: 700 });
  const movedInput = await search.boundingBox(), movedResults = await searchResults.boundingBox();
  assert.ok(Math.abs(movedResults.x - movedInput.x) < 1, 'open results follow the field after the toolbar reflows');
  await page.setViewportSize({ width: 1450, height: 700 });
  await functionMatch.click();
  await page.waitForFunction(() => window.sent.some(m => m.type === 'openSearchSymbol' && m.id === 'function'));
  await search.fill('no_such_symbol');
  await page.getByText('No matching functions or variables.').waitFor();
  await search.press('Escape');
  assert.ok(await searchResults.isHidden());
  searchReady = false;
  await search.fill('count');
  await page.getByText('No matching functions or variables.').waitFor();
  searchReady = true;
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: true } })));
  await page.getByRole('option', { name: /count.*Function.*task.c:4/ }).waitFor({ timeout: 1500 });
  const beforePause = await page.evaluate(() => window.sent.filter(m => m.type === 'searchSymbols').at(-1).requestId);
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: false } })));
  assert.ok(await page.getByText('Search resumes when Dynsight is active.').isVisible());
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: true } })));
  await page.getByRole('option', { name: /count.*Function.*task.c:4/ }).waitFor({ timeout: 1500 });
  await page.evaluate(requestId => window.dispatchEvent(new MessageEvent('message', { data: {
    type: 'symbolSearchResults', requestId, unavailable: true, results: []
  } })), beforePause);
  assert.ok(await page.getByRole('option', { name: /count.*Function.*task.c:4/ }).isVisible(), 'a reply from before suspension cannot replace the resumed search');
  await search.press('ArrowDown');
  const selectedCount = page.getByRole('option', { name: /counter.*Variable/ });
  assert.equal(await selectedCount.getAttribute('aria-selected'), 'true');
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: true, ready: true } })));
  await selectedCount.waitFor({ timeout: 1500 });
  assert.equal(await selectedCount.getAttribute('aria-selected'), 'true', 'an index refresh preserves the keyboard-selected symbol');
  includeVariableMatch = false;
  const openCount = await page.evaluate(() => window.sent.filter(m => m.type === 'openSearchSymbol').length);
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: true } })));
  await page.getByRole('option', { name: /count.*Function.*task.c:4/ }).waitFor({ timeout: 1500 });
  await search.press('Enter');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'openSearchSymbol').length), openCount,
    'if an index refresh removes the selected symbol, Enter never opens a different result');
  includeVariableMatch = true;
  await search.press('Escape');
  const requestsBeforeClosedUpdate = await page.evaluate(() => window.sent.filter(m => m.type === 'searchSymbols').length);
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'symbolSearchIndex', active: true } })));
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'searchSymbols').length), requestsBeforeClosedUpdate,
    'closed search ignores index events');
  await search.press('ArrowDown');
  await selectedCount.waitFor();
  assert.equal(await search.inputValue(), 'count', 'ArrowDown reopens the results for the existing query');
  await search.press('Tab');
  assert.ok(await searchResults.isHidden(), 'tabbing away closes the list');
  await search.focus();
  await selectedCount.waitFor();
  await help.click();
  assert.ok(await searchResults.isHidden(), 'clicking Help closes the results');
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'help')), 'Help still opens the guide directly');

  await page.setViewportSize({ width: 320, height: 240 });
  await search.fill('count');
  await page.getByRole('option', { name: /counter.*Variable/ }).waitFor();
  const requestId = await page.evaluate(() => window.sent.filter(m => m.type === 'searchSymbols').at(-1).requestId);
  await page.evaluate(requestId => window.dispatchEvent(new MessageEvent('message', { data: {
    type: 'symbolSearchResults', requestId, results: Array.from({ length: 30 }, (_, n) =>
      ({ id: String(n), name: `count_${n}`, kind: 'variable', definition: true, path: 'src/state.c', line: n }))
  } })), requestId);
  const shortOverlay = await searchResults.boundingBox(), shortFooter = await page.locator('footer').boundingBox();
  assert.ok(shortOverlay.y + shortOverlay.height <= shortFooter.y, 'search results fit above the footer in a short panel');
  await search.press('ArrowUp');
  const lastMatch = page.getByRole('option', { name: /count_29 / });
  assert.equal(await lastMatch.getAttribute('aria-selected'), 'true');
  assert.ok(await lastMatch.evaluate(option => option.getBoundingClientRect().bottom <= option.closest('.symbol-search-popup').getBoundingClientRect().bottom),
    'keyboard navigation scrolls the last search result into the visible panel');
  await page.screenshot({ path: 'output/playwright/symbol-search-narrow.png' });
  await lastMatch.click({ timeout: 1500 });
  assert.deepEqual(await page.evaluate(() => window.sent.filter(m => m.type === 'openSearchSymbol').at(-1)),
    { type: 'openSearchSymbol', requestId, id: '29' });
  await search.fill('');
  const shortGraph = await page.locator('.graph').boundingBox();
  assert.ok(shortGraph.height >= 26 && shortGraph.y + shortGraph.height <= shortFooter.y + 1, 'graph fits in the short panel');
  const narrowNode = page.locator('[data-node-name="control_task"] .node-title');
  await narrowNode.press('Space');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await groupedDetails.isVisible(), 'focus scrolling leaves the details open');
  const detailBox = await groupedDetails.boundingBox(), anchorBox = await narrowNode.boundingBox();
  assert.ok(detailBox.x >= 0 && detailBox.x + detailBox.width <= 320 && detailBox.y >= 0 && detailBox.y + detailBox.height <= 240);
  assert.ok(detailBox.y + detailBox.height < anchorBox.y || detailBox.y > anchorBox.y + anchorBox.height, 'the bubble leaves the selected symbol visible');
  await page.waitForFunction(() => window.pendingBridge === 0);
  const visibleLines = await sourceLines.evaluateAll(lines => lines.filter(line => {
    const box = line.getBoundingClientRect(), popup = line.closest('.node-details').getBoundingClientRect();
    return box.top >= popup.top && box.bottom <= popup.bottom;
  }).length);
  assert.ok(visibleLines >= 5, `the short panel shows at least five full lines, got ${visibleLines}`);
  await page.screenshot({ path: 'output/playwright/narrow-details.png' });
  await page.locator('.graph').evaluate(graph => { graph.scrollTop = 0; });
  await groupedDetails.waitFor({ state: 'hidden', timeout: 1500 });
  await page.keyboard.press('Escape');
  const fault = fixture.expandedGraph.root;
  const control = fault.children.find(n => n.name === 'control_task');
  const mainCall = control.children.find(n => n.name === 'main');
  const faultJourney = [fault, control, mainCall].map(({ name, key, symbolId, location }) =>
    ({ name, key, id: symbolId, location }));
  await configure({ graph: fixture.expandedGraph, journey: faultJourney, journeyIndex: 2 });
  await page.keyboard.press('Escape');
  await page.locator('.graph > .branch > .node').scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'output/playwright/journey-narrow.png' });
  assert.ok((await page.locator('.graph').boundingBox()).height >= 26, 'the journey leaves room for a node on a short panel');
  await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), settings);
  const longStep = { ...faultJourney[2], name: 'EMS_QUEUE_WRITE_DISPATCH_NEIGHBOR_9' };
  await configure({ journey: [...faultJourney, longStep], journeyIndex: 3 });
  assert.ok(await journey.locator('[aria-current=step]').evaluate(button => {
    const trail = button.parentElement.getBoundingClientRect(), step = button.getBoundingClientRect();
    return step.left >= trail.left - 1 && step.right <= trail.right + 1;
  }), 'a long active step fits beside Code Guide in the narrow header');
  await page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), { ...settings, guide: false });
  await configure({ journey: faultJourney, journeyIndex: 2 });
  await page.setViewportSize({ width: 1450, height: 350 });
  const revisit = journey.getByRole('button', { name: 'control_task' });
  await revisit.click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  const contextCode = page.locator('.context .code');
  await contextCode.evaluate(code => code.scrollTop = code.scrollHeight);
  await configure({});
  assert.ok(await contextCode.evaluate(code => code.scrollTop > code.clientHeight), 'a refresh preserves manual scrolling');
  await revisit.click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await contextCode.evaluate(code => code.scrollTop), 0, 'revisiting the same step reveals its line again');
  await page.setViewportSize({ width: 1450, height: 700 });
  await page.locator('.graph').evaluate(graph => { graph.scrollTop = 0; });
  await narrowNode.hover();
  await groupedDetails.locator('.site-preview .call-line').waitFor({ timeout: 2000 });
  assert.equal(await page.locator('[data-node-name=main]').count(), 2);
  assert.equal(await page.locator('.journey-link > [data-node-name=main]').count(), 1, 'only the traversed occurrence is marked');
  await page.screenshot({ path: 'output/playwright/journey-preview.png' });
  await page.evaluate(() => document.body.classList.add('vscode-light'));
  await page.screenshot({ path: 'output/playwright/journey-preview-light.png' });
  await page.evaluate(() => document.body.classList.remove('vscode-light'));
  await page.keyboard.press('Escape');
  const manyCalls = structuredClone(fixture.graph);
  const repeated = manyCalls.root.children.find(node => node.name === 'control_task');
  repeated.sites = Array.from({ length: 30 }, (_, index) => {
    const site = { ...control.sites[index % 2], id: 'occurrence-' + index };
    items.set(site.id, site.location);
    return site;
  });
  await configure({ graph: manyCalls });
  await narrowNode.press('Space');
  await groupedDetails.locator('[data-site=occurrence-29]').focus();
  await page.waitForFunction(() => window.pendingBridge === 0);
  const highlighted = groupedDetails.locator('.site-preview .call-line');
  assert.match(await highlighted.textContent(), /check_fault\(2\)/);
  const previewBox = await highlighted.boundingBox(), dialogBox = await groupedDetails.boundingBox();
  assert.ok(previewBox.y >= dialogBox.y && previewBox.y + previewBox.height <= dialogBox.y + dialogBox.height,
    'the call line stays visible when comparing sites near the end of a long list');
  await page.keyboard.press('Escape');
  preview(fixture.graph.root.symbolId);
  await configure({ graph: fixture.graph, journey: undefined, journeyIndex: undefined });
  const savedSymbols = page.getByRole('group', { name: 'Saved symbols', exact: true });
  assert.equal(await savedSymbols.locator('.slot-recall').count(), 5);
  assert.equal(await savedSymbols.getByRole('button', { name: 'Slot 1: empty', exact: true }).isDisabled(), true);
  await configure({ slots: [{ slot: 0, name: 'remembered_function', kind: 'function', locked: false },
    { slot: 1, name: 'remembered_variable', kind: 'variable', locked: true }], canGoBack: true });
  const slotOne = savedSymbols.getByRole('button', { name: 'Slot 1: remembered_function', exact: true });
  await slotOne.hover(); assert.equal(await slotOne.getAttribute('title'), 'remembered_function');
  assert.equal(await savedSymbols.getByRole('button', { name: 'Slot 2: remembered_variable', exact: true }).getAttribute('title'), 'remembered_variable');
  await savedSymbols.getByRole('button', { name: 'Lock slot 1', exact: true }).click();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'lockSlot' && m.slot === 0 && m.locked === true)));
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'recallSlot').length), 0, 'locking never recalls');
  const lockMessagesBeforeRecall = await page.evaluate(() => window.sent.filter(m => m.type === 'lock').length);
  await slotOne.click(); assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'recallSlot' && m.slot === 0)));
  assert.equal(await page.getByRole('button', { name: 'Following selection', exact: true }).getAttribute('aria-pressed'), 'false');
  await configure({ locked: true });
  await slotOne.click();
  assert.equal(await page.getByRole('button', { name: 'Pinned · Follow paused', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'lock').length), lockMessagesBeforeRecall, 'recall never sends a follow toggle');
  await configure({ locked: false });
  await savedSymbols.getByRole('button', { name: 'Slot 2: remembered_variable', exact: true }).click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: 'Clear slot 2', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  const rememberedNode = page.locator('[data-node-name="control_task"] .node-title').first();
  const rememberedKey = await rememberedNode.getAttribute('data-key');
  const rememberedId = await rememberedNode.getAttribute('data-symbol-id');
  const recalledCallee = fixture.navigation.both.root.children.find(node => node.name === 'alpha');
  preview(recalledCallee.symbolId);
  await configure({ graph: fixture.navigation.both, mode: 'both', selectedNodeKey: recalledCallee.key });
  assert.equal(await page.locator('[data-node-name="alpha"] .node-title').first().evaluate(node => node.classList.contains('selected')), true, 'full-tree recall selects the saved descendant while previewing its definition');
  assert.equal(await page.locator('.node-title.selected').count(), 1);
  preview(fixture.graph.root.symbolId); await configure({ graph: fixture.graph, mode: 'references', selectedNodeKey: undefined });
  await rememberedNode.click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: /^Save to slot 2/ }).isDisabled(), true);
  await page.getByRole('menuitem', { name: /^Save to slot 1/ }).click();
  assert.ok(await page.evaluate(key => window.sent.some(m => m.type === 'saveSlot' && m.slot === 0 && m.key === key), rememberedKey));
  assert.ok(await page.evaluate(id => window.sent.some(m => m.type === 'saveSlot' && m.symbolId === id), rememberedId));
  assert.equal(await page.getByRole('button', { name: 'Back', exact: true }).count(), 0, 'Back uses the keyboard, not a toolbar button');
  assert.match(await page.locator('.footer-shortcuts').textContent(), /Backspace Undo/);
  await rememberedNode.focus(); await page.keyboard.press('Backspace');
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'back')));
  await slotOne.focus(); await page.keyboard.press('Shift+F10');
  await page.getByRole('menuitem', { name: 'Clear slot 1', exact: true }).click();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'clearSlot' && m.slot === 0)));
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/symbol-slots.png', fullPage: true });
  await configure({ slots: [], canGoBack: false });
  const backBeforeEmpty = await page.evaluate(() => window.sent.filter(m => m.type === 'back').length);
  await rememberedNode.focus(); await page.keyboard.press('Backspace');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'back').length), backBeforeEmpty, 'empty history is a no-op');
  await configure({ canGoBack: true });
  await page.evaluate(() => { const input = document.createElement('input'); input.id = 'backspace-edit'; document.querySelector('.relation').append(input); });
  await page.locator('#backspace-edit').fill('abc'); await page.keyboard.press('Backspace');
  assert.equal(await page.locator('#backspace-edit').inputValue(), 'ab');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'back').length), backBeforeEmpty, 'Backspace still edits input text');
  await page.locator('#backspace-edit').evaluate(input => input.remove());
  await page.getByRole('combobox', { name: 'Depth', exact: true }).focus(); await page.keyboard.press('Backspace');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'back').length), backBeforeEmpty, 'toolbar fields do not trigger graph Back');
  await configure({ graph: fixture.expandedGraph });
  await page.locator('[data-node-name="main"] .node-title').first().focus();
  await configure({ graph: fixture.graph });
  assert.equal(await page.locator('.graph').evaluate(node => node === document.activeElement), true, 'removed focused nodes return focus to Relation for repeated Backspace');
  await page.keyboard.press('Backspace');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'back').length), backBeforeEmpty + 1);
  await configure({ canGoBack: false });
  const aiDiagnostics = { environment:'test', host:{at:Date.now(),heapUsed:1,heapLimit:100,external:0},
    copilot:{state:'more-callbacks-available',total:7,completed:5,requests:5,cacheHits:0,remaining:2,failures:0,candidates:0,notFound:5,contextLimited:1} };
  await page.locator('.graph > .branch').evaluate(node=>{node.dataset.aiProgress='retained';});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.equal(await page.locator('.copilot-progress').count(),1,'AI progress must be visible outside Diagnostics');
  assert.match(await page.locator('.copilot-progress').textContent(),/5\/7 processed.*Remaining: 2/);
  assert.equal(await page.locator('.graph > .branch').getAttribute('data-ai-progress'),'retained','progress does not rerender the graph');
  for (const provider of ['Claude Code','Codex']) {
    Object.assign(aiDiagnostics.copilot,{provider,model:'Balanced model',state:'request-failed',error:'Sign in with the selected CLI'});
    await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
    assert.match(await page.locator('.copilot-progress').textContent(),new RegExp(`${provider}: request failed`));
    assert.match(await page.locator('.copilot-progress').textContent(),/Sign in with the selected CLI/);
    assert.match(await page.locator('.copilot-progress').textContent(),/Model: Balanced model/);
    assert.doesNotMatch(await page.locator('.copilot-progress').textContent(),/Copilot/);
  }
  delete aiDiagnostics.copilot.provider;delete aiDiagnostics.copilot.model;delete aiDiagnostics.copilot.error;
  assert.equal(await page.getByRole('button',{name:'Choose callback…',exact:true}).count(),0,'enabled analysis must not require choosing a callback');
  Object.assign(aiDiagnostics.copilot,{state:'analyzing',automatic:true});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.equal(await page.getByRole('button',{name:'Choose callback…',exact:true}).count(),0);
  await page.getByRole('button',{name:'Stop analysis',exact:true}).click();
  assert.ok(await page.evaluate(()=>window.sent.some(m=>m.type==='copilotStop')));
  Object.assign(aiDiagnostics.copilot,{state:'stopped',automatic:false});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.match(await page.locator('.copilot-progress').textContent(),/stopped.*5\/7/);
  assert.equal(await page.getByRole('button',{name:'Choose callback…',exact:true}).count(),0);
  Object.assign(aiDiagnostics.copilot,{state:'ready',completed:7,remaining:0,notFound:7});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.match(await page.locator('.copilot-progress').textContent(),/All detected sites processed.*7\/7/);
  assert.match(await page.locator('.copilot-progress').textContent(),/No candidate in supplied context: 7/);
  assert.equal(await page.getByRole('button',{name:'Choose callback…',exact:true}).count(),0);
  Object.assign(aiDiagnostics.copilot,{total:0,completed:0,excluded:7});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.match(await page.locator('.copilot-progress').textContent(),/No callback sites in AI scope.*Excluded by path: 7/);
  Object.assign(aiDiagnostics.copilot,{total:7,completed:7,excluded:0});
  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  for (const [waitReason, message] of [
    ['unsaved-sources', 'Save all modified C/H files'],
    ['indexing', 'Waiting for local indexing'],
    ['source-update', 'Waiting for source changes'],
    ['relations', 'Waiting for local relation analysis'],
    ['cache-rebuild-required', 'Saved index is unavailable'],
    ['worker-unavailable', 'Analysis Worker stopped'],
    ['analysis-failed', 'Local relation analysis failed'],
    ['source-failed', 'Some source files failed to index'],
    ['closed', 'Workspace analysis has closed']
  ]) {
    Object.assign(aiDiagnostics.copilot,{state:'waiting-for-saved-index',automatic:true,waitReason,total:0,completed:0});
    await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
    const footer = await page.locator('.copilot-progress').textContent();
    assert.ok(footer.includes(message));
    assert.doesNotMatch(footer,/0\/0|Remaining:|Failed:/);
    const details = await page.locator('.memory-diagnostics').textContent();
    assert.ok(details.includes(message));
    assert.match(details,/Requests this session: 5/);
    assert.doesNotMatch(details,/Processed: 0\/0/);
    assert.equal(await page.getByRole('button',{name:'Choose callback…',exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'Stop analysis',exact:true}).count(),1,'a paused automatic job can be stopped');
  }
  await page.screenshot({ path: 'output/playwright/copilot-waiting.png' });
  Object.assign(aiDiagnostics.copilot,{state:'ready',automatic:false,waitReason:undefined,total:7,completed:7});
  await page.evaluate(diagnostics=>window.dispatchEvent(new MessageEvent('message',{data:{type:'diagnostics',diagnostics}})),aiDiagnostics);
  assert.match(await page.locator('.copilot-progress').textContent(),/7\/7 processed/);
  assert.doesNotMatch(await page.locator('.memory-diagnostics').textContent(),/Copilot paused/);
  await page.getByRole('button',{name:'Close',exact:true}).click();
  assert.equal(await page.locator('option[value="both"]').textContent(), 'Callers & Callees');
  await page.getByRole('button', { name: 'Settings', exact: true }).click({ timeout: 3000 });
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'settings')), 'Settings button requests scope configuration');
  await page.getByRole('button', { name: 'Help · 사용법', exact: true }).click();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'help')), 'Help button requests offline guide');
  for (const form of ['declaration', 'definition']) {
    const glyph = page.locator(`.symbol-icon[data-form="${form}"]`).first();
    assert.equal(await glyph.textContent(), 'ƒ', `${form} retains the original function glyph`);
    const background = await glyph.evaluate(node => getComputedStyle(node).backgroundColor);
    assert.equal(background === 'rgba(0, 0, 0, 0)', form === 'declaration', 'fill distinguishes declaration and definition');
    const box = await glyph.boundingBox();
    assert.equal(box.width, 16, 'function icon keeps the original width');
    assert.equal(box.height, 16, 'function icon keeps the original height');
    const node = glyph.locator('..');
    assert.ok((await node.getAttribute('aria-label')).includes(`Function ${form}`));
    await node.focus();
    await page.keyboard.press('Space');
    assert.equal(await page.locator('.detail-kind').textContent(), `Function ${form}`);
    await page.keyboard.press('Escape');
  }
  const conditionalIcon = page.locator('[data-node-name="optional_task"] .symbol-icon');
  assert.equal(await conditionalIcon.evaluate(node => getComputedStyle(node).borderStyle), 'dashed');
  assert.equal(await conditionalIcon.evaluate(node => getComputedStyle(node).backgroundClip), 'content-box', 'filled functions leave a gap so dashed borders remain visible');
  const depthSelector = page.getByRole('combobox', { name: 'Depth', exact: true });
  for (const level of [2, 3, 4, 5]) {
    await depthSelector.click();
    await page.evaluate(state => {
      const selector = document.querySelector('[aria-label="Depth"]');
      for (let count = 1; count <= 5; count++) {
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: { ...state, status: 'Indexing C sources…', fileCount: count } } }));
      }
      window.depthStillFocused = selector.isConnected && document.activeElement === selector;
    }, state);
    assert.equal(await page.evaluate(() => window.depthStillFocused), true, 'index progress must preserve the open depth selector and focus');
    await page.keyboard.press('Escape');
    await depthSelector.selectOption(String(level));
    await page.waitForFunction(level => window.sent.some(m => m.type === 'depth' && m.value === level), level);
    assert.equal(await depthSelector.inputValue(), String(level));
  }
  await depthSelector.selectOption('1');
  await page.getByRole('combobox', { name: 'Relation type' }).click();
  assert.equal(await page.evaluate(state => {
    const selector = document.activeElement;
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: { ...state, graph: undefined } } }));
    return selector.isConnected && document.activeElement === selector;
  }, state), true, 'graph updates preserve the relation type selector');
  await page.keyboard.press('Escape');
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const caller = page.locator('[data-node-name="control_task"]');
  assert.equal((await connector(caller)).direction, -1, 'calls in References point to the referenced function');
  assert.equal((await connector(page.locator('[data-node-name="fault_handlers"]'))).direction, 0, 'plain references have no call arrow');
  for (const delay of [0, 150, 300]) {
    const openCount = await page.evaluate(() => window.sent.filter(m => m.type === 'open').length);
    await caller.locator('.node-title').dblclick({ delay });
    await page.waitForFunction(count => window.sent.filter(m => m.type === 'open').length > count, openCount);
    assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id), fixture.graph.root.children.find(node => node.name === 'control_task').symbolId, 'double-click opens the original symbol after expansion moves nodes');
    state.graph = fixture.graph;
    preview(fixture.graph.root.symbolId);
    await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  }
  assert.ok((await caller.boundingBox()).height <= 26, 'compact single-line node');
  assert.equal(await caller.locator('.site').count(), 0);
  const popup = page.getByRole('dialog', { name: 'Symbol details' });
  await caller.hover();
  await page.waitForTimeout(300);
  assert.equal(await popup.isVisible(), false, 'hover waits for 500 ms');
  const callerBox = await caller.boundingBox();
  await page.mouse.move(callerBox.x + 12, callerBox.y + 12);
  await page.waitForTimeout(300);
  assert.equal(await popup.isVisible(), false, 'moving within the node restarts the wait');
  await popup.waitFor({ state: 'visible', timeout: 500 });
  const popupColors = await popup.evaluate(p => ['.detail-name', '.detail-location', '.site-kind'].map(selector => getComputedStyle(p.querySelector(selector)).color));
  assert.equal(new Set(popupColors).size, 3, 'popup distinguishes symbol, location and reference kind');

  assert.equal(await popup.locator('.site').count(), 2);
  const snippet = popup.locator('.site-preview'), callLine = snippet.locator('.call-line');
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await snippet.locator('.site-line').count(), 7);
  assert.match(await callLine.textContent(), /check_fault\(1\)/);
  assert.equal(await callLine.locator('.syntax-function').textContent(), 'check_fault');
  const firstRequest = await page.evaluate(() => window.sent.filter(m => m.type === 'requestCallSite').at(-1));
  const oldContext = await page.locator('.context').innerText();
  await popup.locator('.site').last().hover();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await callLine.textContent(), /check_fault\(2\)/);
  await page.evaluate(requestId => window.dispatchEvent(new MessageEvent('message', { data: {
    type: 'callSitePreview', requestId, preview: { firstLine: 0, line: 0, column: 0, text: 'wrong();' }
  } })), firstRequest.requestId);
  assert.match(await callLine.textContent(), /check_fault\(2\)/);
  assert.equal(await page.locator('.context').innerText(), oldContext);
  await popup.getByRole('button', { name: 'Definition', exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await sourceLines.count(), 7);
  assert.match(await sourceLines.first().textContent(), /void control_task\(void\)/);
  await popup.getByRole('button', { name: 'Call site', exact: true }).click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await callLine.textContent(), /check_fault\(2\)/, 'return to the previously hovered call');
  assert.equal(await page.locator('.context').innerText(), oldContext);
  const hoveredFile = fixture.files.find(file => file.uri === control.sites[1].location.uri);
  const originalText = hoveredFile.text;
  hoveredFile.text = originalText.replace('check_fault(2)', 'check_fault(3)');
  await configure({ sourceRevision: 1 });
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await callLine.textContent(), /check_fault\(3\)/, 'an open preview refreshes the hovered call after an edit');
  hoveredFile.text = originalText;
  await configure({ sourceRevision: 2 });
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await callLine.textContent(), /check_fault\(2\)/);
  await popup.locator('.site').first().focus();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await callLine.textContent(), /check_fault\(1\)/);
  await caller.hover();
  assert.ok((await connector(caller)).width > (await connector(page.locator('[data-node-name="optional_task"]'))).width,
    'hover highlights the current branch');
  assert.ok((await caller.boundingBox()).height <= 26, 'hover does not resize graph');
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/relation-hover.png', fullPage: true });
  await popup.locator('.site').nth(1).click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('check_fault(2)'));
  assert.equal(await page.locator('.code-line.highlight .syntax-function').textContent(), 'check_fault');
  const contextCall = page.locator('.code-line.highlight .syntax-function');
  await contextCall.click();
  const contextNavigation = await page.evaluate(() => window.sent.filter(m => m.type === 'navigateContext').at(-1));
  assert.ok(contextNavigation, 'Context code click sends navigation');
  assert.equal(contextNavigation.uri, state.context.location.uri);
  assert.equal(contextNavigation.line, state.context.location.line);
  assert.equal(contextNavigation.column, state.context.text.split('\n')[contextNavigation.line].indexOf('check_fault'));
  const navigationCount = await page.evaluate(() => window.sent.filter(m => m.type === 'navigateContext').length);
  const callBox = await contextCall.boundingBox();
  await page.mouse.move(callBox.x + 1, callBox.y + callBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(callBox.x + callBox.width - 1, callBox.y + callBox.height / 2, { steps: 5 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'navigateContext').length), navigationCount, 'drag selection does not navigate');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  assert.ok(await page.locator('.syntax-type').count() > 0);
  assert.equal(await page.locator('[data-root-name]').getAttribute('data-root-name'), 'check_fault');
  assert.equal(await page.locator('[data-node-name="fault_handlers"] .symbol-icon').getAttribute('data-kind'), 'variable');
  await caller.locator('.node-title').focus();
  await page.keyboard.press('ArrowRight');
  await page.locator('[data-node-name="main"]').first().waitFor({ timeout: 3000 });
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'expand')));
  await caller.locator('.node-title').focus();
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => !document.querySelector('[data-node-name="main"]'));
  await caller.locator('.node-title').focus();
  await page.keyboard.press('Shift+ArrowRight');
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'expandSpecial')));
  await caller.hover();
  await popup.locator('.site').first().dblclick();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'open')));
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  await caller.locator('.node-title').click();
  await page.locator('[data-node-name="main"]').first().waitFor({ timeout: 3000 });
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('control_task(void)'));
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'selectNode')), 'node click requests preview and expansion together');
  await page.waitForFunction(() => window.pendingBridge === 0);
  // Expansion can move another node under the pointer; isolate keyboard navigation from hover.
  await page.mouse.move(10, 10);
  await caller.locator('.node-title').focus();
  await page.keyboard.press('Space');
  await popup.waitFor({ state: 'visible' });
  await page.keyboard.press('Tab');
  assert.ok(await popup.evaluate(p => p.contains(document.activeElement)), 'keyboard access to popup');
  await page.keyboard.press('Escape');
  await page.mouse.move(10, 10);
  await caller.hover();
  await page.waitForTimeout(400);
  await page.mouse.move(10, 10);
  await page.waitForTimeout(750);
  assert.equal(await popup.isVisible(), false, 'leaving cancels pending popup');
  await page.locator('[data-node-name="optional_task"] .node-title').click();
  await page.waitForTimeout(300);
  assert.equal(await popup.isVisible(), false, 'single-site mouse focus cannot bypass hover delay');
  await caller.locator('.node-title').click();
  assert.equal(await popup.isVisible(), true, 'a repeated call in one function shows its locations on click');
  await page.keyboard.press('Space');
  await popup.waitFor({ state: 'visible', timeout: 500 });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Following selection', exact: true }).click();
  const pinned = page.getByRole('button', { name: 'Pinned · Follow paused', exact: true });
  assert.equal(await pinned.getAttribute('aria-pressed'), 'true');
  await caller.locator('.node-title').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Pin this symbol', exact: true }).click();
  const callerKey = await caller.locator('.node-title').getAttribute('data-key');
  assert.ok(await page.evaluate(key => window.sent.some(m => m.type === 'pinNode' && m.key === key), callerKey),
    'right-click pin targets the node, including while already pinned');
  await page.locator('.pane-heading').last().click({ button: 'right' });
  assert.equal(await page.getByRole('menuitem', { name: 'Pin this symbol', exact: true }).count(), 0,
    'background menu does not offer an unrelated pin');
  await page.keyboard.press('Escape');
  const previousGraph = state.graph;
  const pinnedTitle = page.locator('.graph > .branch > .node > .node-title');
  await pinnedTitle.press('Space');
  await configure({ graph: previousGraph === fixture.graph ? fixture.expandedGraph : fixture.graph });
  const pinnedBox = await pinnedTitle.boundingBox();
  assert.ok((await popup.boundingBox()).x > pinnedBox.x + pinnedBox.width, 'restored details clear the pin marker');
  await page.keyboard.press('Escape');
  await configure({ graph: fixture.calleeGraph });
  assert.equal(await page.locator('.pin-marker').locator('xpath=ancestor::article').getAttribute('data-node-name'), fixture.calleeGraph.root.name,
    'pin marker follows the replacement root');
  await page.getByRole('button', { name: 'Go to pinned symbol', exact: true }).click();
  assert.ok(await page.evaluate(id => window.sent.some(m => m.type === 'open' && m.id === id), fixture.calleeGraph.root.symbolId),
    'return to pin opens the replacement symbol');
  await configure({ graph: previousGraph });
  await pinned.click();
  assert.equal(await page.getByRole('button', { name: 'Following selection', exact: true }).getAttribute('aria-pressed'), 'false');
  const divider = page.getByRole('separator');
  await divider.focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await divider.getAttribute('aria-valuenow'), '39');
  assert.deepEqual(errors, []);
  await mkdir('output/playwright', { recursive: true });
  await page.screenshot({ path: 'output/playwright/relation-context.png', fullPage: true });
  const functionIconColors = await page.locator('.symbol-icon[data-form]').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color));
  await page.evaluate(() => document.body.classList.add('vscode-light'));
  assert.notDeepEqual(await page.locator('.symbol-icon[data-form]').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).color)), functionIconColors, 'function icons use stronger colors on light backgrounds');
  const colors = await page.evaluate(() => ['function', 'type', 'keyword'].map(kind => getComputedStyle(document.querySelector('.syntax-' + kind)).color));
  assert.equal(new Set(colors).size, 3, 'distinct syntax colors in light theme');
  await page.screenshot({ path: 'output/playwright/relation-context-light.png', fullPage: true });
  await caller.locator('.node-title').focus();
  await page.keyboard.press('Space');
  await popup.waitFor({ state: 'visible' });
  const lightPopupColors = await popup.evaluate(p => ['.detail-name', '.detail-location', '.site-kind'].map(selector => getComputedStyle(p.querySelector(selector)).color));
  assert.equal(new Set(lightPopupColors).size, 3, 'popup tint also distinguishes information in light theme');
  await page.screenshot({ path: 'output/playwright/relation-hover-light.png', fullPage: true });
  await page.locator('[data-node-name="optional_task"] .node-title').focus();
  await page.keyboard.press('Space');
  assert.ok(await popup.locator('.condition .syntax-preprocessor').count() > 0, 'popup conditions use syntax colors');
  await page.keyboard.press('Escape');
  state.graph = fixture.variableGraphs.all;
  state.depth = 2;
  state.mode = 'callers';
  preview(state.graph.root.symbolId);
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const accessSelector = page.getByRole('combobox', { name: 'Variable access' });
  assert.equal(await accessSelector.inputValue(), 'all');
  assert.equal(await page.getByRole('combobox', { name: 'Relation type' }).count(), 0);
  assert.equal(await page.locator('[data-node-name="state"] .symbol-icon').getAttribute('data-kind'), 'variable');
  for (const theme of ['vscode-light', 'vscode-dark']) {
    await page.evaluate(theme => { document.body.className = theme; }, theme);
    const colors = await page.locator('.graph .access-badge').evaluateAll(badges => badges.map(b => getComputedStyle(b).color));
    assert.equal(new Set(colors).size, 4, 'four access colors in each theme');
  }
  const writer = page.locator('[data-node-name="writer"]');
  assert.ok((await writer.boundingBox()).height <= 26, 'access badges preserve compact node height');
  assert.equal(await writer.locator('.access-badge').textContent(), 'W');
  await writer.locator('.node-title').click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('state = 1;'), 'variable node previews actual use');
  await page.keyboard.press('Space');
  await popup.waitFor({ state: 'visible' });
  assert.equal(await popup.locator('[data-access="write"]').count(), 2);
  assert.equal(await popup.locator('.site-preview').count(), 0);
  await popup.locator('.site').nth(1).click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('state = 2;'));
  assert.equal(await page.locator('[data-root-name]').getAttribute('data-root-name'), 'state');
  await page.screenshot({ path: 'output/playwright/variable-access.png', fullPage: true });
  await page.keyboard.press('Escape');
  for (const [filter, names] of [['read', ['reader', 'updater']], ['write', ['updater', 'writer']], ['readwrite', ['updater']], ['address', ['escape']]]) {
    await accessSelector.selectOption(filter);
    await page.waitForFunction(value => document.querySelector('[aria-label="Variable access"]').value === value, filter);
    const direct = await page.locator('.graph > .branch > .children > .branch > .node').evaluateAll(nodes => nodes.map(n => n.dataset.nodeName));
    assert.deepEqual(direct, names);
  }
  await page.locator('[data-node-name="escape"] .node-title').focus();
  await page.keyboard.press('Space');
  assert.ok((await popup.textContent()).includes('Writes inside the receiving function are not tracked'));
  await page.keyboard.press('Escape');
  state.graph = fixture.graph;
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  assert.equal(await page.getByRole('combobox', { name: 'Relation type' }).inputValue(), 'callers', 'function mode is preserved');
  const relationSelector = page.getByRole('combobox', { name: 'Relation type' });
  assert.equal(await relationSelector.locator('option[value="callees"]').count(), 1, 'Callees available in existing selector');
  await relationSelector.selectOption('callees');
  await page.locator('[data-root-name="outgoing"]').waitFor();
  const callee = page.locator('[data-node-name="check_fault"] .node-title');
  assert.equal((await connector(callee.locator('..'))).style, 'solid');
  await callee.click();
  assert.equal(await popup.isVisible(), true, 'repeated outgoing calls show locations on click');
  assert.match(await page.locator('.code-line.highlight').textContent(), /void check_fault\(int value\)/);
  await callee.press('Enter');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id), fixture.calleeGraph.root.children.find(n => n.name === 'check_fault').sites[0].id);
  for (const [name, warning] of [['CHECK', 'Macro invocation'], ['handler', 'Indirect call'], ['ops->run', 'Indirect call'], ['missing', 'Unresolved call']]) {
    const title = page.locator(`[data-node-name="${name}"] .node-title`);
    await title.focus(); await title.press('Space');
    assert.equal((await connector(title.locator('..'))).style, 'dashed', warning);
    assert.ok((await popup.textContent()).includes(warning));
    assert.equal(await popup.locator('.node-actions').count(), 0, 'unresolved targets have no misleading expansion controls');
    assert.ok((await title.boundingBox()).height <= 26);
    await page.keyboard.press('Escape');
  }
  await page.screenshot({ path: 'output/playwright/callees.png', fullPage: true });
  await configure({ mode: 'references', graph: fixture.evaluationGraph });
  assert.equal((await connector(page.locator('[data-node-name="actual"]'))).direction, -1);
  const unevaluated = page.locator('[data-node-name="unevaluated"]');
  assert.equal((await connector(unevaluated)).direction, 0, 'sizeof only references the function');
  await unevaluated.locator('.node-title').press('Space');
  assert.equal(await popup.locator('.site-kind').textContent(), 'Reference');
  await popup.locator('.site[data-site]').focus();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(await sourceTarget.locator('.call-token').textContent(), 'compute');
  await page.keyboard.press('Escape');
  const compute = fixture.evaluationGraph.root;
  const referenceSteps = [compute, compute.children.find(n => n.name === 'unevaluated')]
    .map(({ name, key, symbolId, location }) => ({ name, key, id: symbolId, location }));
  await configure({ journey: referenceSteps, journeyIndex: 1 });
  const traversedReference = await connector(unevaluated);
  assert.equal(traversedReference.width, 4, 'the journey continues across a plain function reference');
  assert.equal(traversedReference.direction, 0, 'a visited reference still has no call arrow');
  assert.equal(await unevaluated.locator('..').locator(':scope > .journey-stem').count(), 1);
  assert.equal((await connector(page.locator('[data-node-name="actual"]'))).width, 2, 'unvisited sibling stays thin');
  await configure({ graph: fixture.macroReferences, journey: undefined, journeyIndex: undefined });
  const macroCaller = page.locator('[data-node-name="outgoing"]');
  assert.equal((await connector(macroCaller)).style, 'dashed', 'unexpanded macros use the same line in References and Callees');
  await macroCaller.locator('.node-title').press('Space');
  assert.match(await popup.textContent(), /Macro invocation/);
  await page.keyboard.press('Escape');
  state.mode = 'callees';
  state.graph = fixture.macroGraph;
  preview(state.graph.root.symbolId);
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const macroTarget = page.locator('[data-node-name="macro_target"] .node-title');
  assert.equal((await connector(macroTarget.locator('..'))).style, 'solid', 'expanded macro calls a known function');
  await macroTarget.click();
  assert.match(await page.locator('.code-line.highlight').textContent(), /void macro_target\(int x\)/);
  await macroTarget.focus(); await macroTarget.press('Space');
  assert.ok((await popup.textContent()).includes('Macro-expanded call · WRAP → CALL'));
  assert.ok((await popup.textContent()).includes('macro.h'));
  assert.ok(await popup.locator('.syntax-function').count());
  assert.equal(await popup.locator('.node-actions').count(), 1);
  assert.ok((await macroTarget.boundingBox()).height <= 26);
  await page.screenshot({ path: 'output/playwright/macro-calls.png', fullPage: true });
  await page.keyboard.press('Escape');
  state.graph = fixture.pointerGraph;
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const pointerTarget = page.locator('[data-node-name="callback_target"] .node-title');
  const pointerLink = await connector(pointerTarget.locator('..'));
  assert.equal(pointerLink.style, 'dashed', 'an inferred target is not a direct call');
  assert.equal(pointerLink.direction, 1);
  await pointerTarget.click();
  assert.match(await page.locator('.code-line.highlight').textContent(), /void callback_target/);
  await pointerTarget.press('Enter');
  assert.equal(await page.evaluate(() => window.sent.filter(m => m.type === 'open').at(-1).id),
    fixture.pointerGraph.root.children.find(node => node.name === 'callback_target').sites[0].id);
  assert.ok((await pointerTarget.boundingBox()).height <= 26);
  assert.equal(await pointerTarget.locator('.symbol-icon').evaluate(node => getComputedStyle(node).borderStyle), 'dashed');
  await pointerTarget.focus(); await pointerTarget.press('Space');
  assert.ok((await popup.textContent()).includes('Inferred call · callbacks.run'));
  assert.ok(await popup.locator('.evidence').count());
  assert.equal(await popup.locator('.node-actions').count(), 1);
  await popup.locator('.site[data-site]').first().click();
  assert.match(await page.locator('.code-line.highlight').textContent(), /callbacks\.run\(\)/);
  await popup.locator('.evidence').first().click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('callback_target'));
  await page.screenshot({ path: 'output/playwright/inferred-calls.png', fullPage: true });
  await page.keyboard.press('Escape');
  await configure({ graph: fixture.aiUnresolvedGraph });
  assert.equal(await page.locator('.node-title[aria-label*="Indirect call"]').count(), 1);
  const aiGraph = structuredClone(fixture.aiGraph);
  const aiTarget = aiGraph.root.children.find(node => node.name === 'callback_target');
  await configure({ graph: aiGraph });
  assert.equal(await page.locator('.node-title[aria-label*="Indirect call"]').count(), 0, 'AI candidates replace the original indirect entry');
  assert.ok((await pointerTarget.textContent()).includes('AI candidate'));
  assert.equal((await connector(pointerTarget.locator('..'))).style, 'dashed');
  assert.equal(await pointerTarget.getAttribute('data-preview'), aiTarget.symbolId, 'AI title opens the candidate definition');
  await pointerTarget.click();
  assert.match(await page.locator('.code-line.highlight').textContent(), /void callback_target/);
  await pointerTarget.press('Enter');
  assert.equal(await page.evaluate(() => window.sent.filter(message => message.type === 'open').at(-1).id), aiTarget.symbolId);
  await pointerTarget.dblclick();
  assert.equal(await page.evaluate(() => window.sent.filter(message => message.type === 'open').at(-1).id), aiTarget.symbolId);
  await pointerTarget.focus(); await pointerTarget.press('Space');
  assert.ok((await popup.textContent()).includes('This is not proof of invocation.'));
  assert.ok((await popup.textContent()).includes('AI candidate · callbacks.run'));
  assert.equal(await popup.locator('.node-actions').count(), 1, 'candidate definition retains expansion actions');
  await popup.locator('.site:not(.evidence)').first().click();
  assert.match(await page.locator('.code-line.highlight').textContent(), /callbacks\.run\(\)/, 'the original callback invocation remains available');
  await page.screenshot({ path: 'output/playwright/copilot-candidates.png', fullPage: true });
  await page.keyboard.press('Escape');
  aiTarget.callKind = 'registered'; aiTarget.sites.forEach(site => site.callKind = 'registered');
  await configure({ graph: aiGraph });
  assert.ok((await pointerTarget.textContent()).includes('Registered candidate'));
  assert.equal((await connector(pointerTarget.locator('..'))).style, 'dashed');
  await pointerTarget.focus(); await pointerTarget.press('Space');
  assert.ok((await popup.textContent()).includes('Registered candidate · callbacks.run'));
  assert.ok((await popup.textContent()).includes('This is not proof of invocation.'));
  assert.ok(await popup.locator('.evidence').count());
  await page.keyboard.press('Escape');
  await configure({ graph: fixture.registrationGraph });
  const registrationTarget = page.locator('[data-node-name="registration_target"] .node-title');
  assert.ok((await registrationTarget.textContent()).includes('Registration'));
  assert.ok(!(await registrationTarget.textContent()).includes('Registered candidate'));
  const registrationLink = await connector(page.locator('[data-node-name="registration_target"]'));
  assert.equal(registrationLink.style, 'dotted');
  assert.equal(registrationLink.direction, 0);
  await registrationTarget.click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('fp)(void)=registration_target'));
  await registrationTarget.focus(); await registrationTarget.press('Space');
  assert.ok((await popup.textContent()).includes('Registration · fp'));
  assert.ok((await popup.textContent()).includes('This is not proof of invocation.'));
  assert.equal(await popup.locator('.site-kind[data-kind="reference"]').textContent(), 'Registration');
  await page.screenshot({ path: 'output/playwright/callback-registration.png', fullPage: true });
  await page.keyboard.press('Escape');
  preview(fixture.pointerGraph.root.children.find(node => node.name === 'callback_target').sites[0].id);
  for (const tag of ['struct', 'union', 'enum', undefined]) {
    await configure({ graph: undefined, unresolvedType: { name: 'Safety', tag } });
    assert.equal(await page.locator('.graph .empty').textContent(), 'Definition not found for ' + (tag ?? 'type') + ' Safety.');
  }
  await configure({ graph: undefined, unresolvedType: undefined, callback: fixture.callback });
  const callbackChoice = page.getByRole('combobox', { name: 'Select callback target' });
  assert.ok((await callbackChoice.textContent()).includes('callback_target'), 'candidate options include function names');
  assert.ok((await page.locator('.candidates').textContent()).includes('Candidates'));
  assert.equal(await page.getByRole('button', { name: 'Following selection', exact: true }).isDisabled(), true, 'choose a callback target before pinning');
  await page.screenshot({ path: 'output/playwright/callback-targets.png', fullPage: true });
  await callbackChoice.selectOption(fixture.callback.targets[0].id);
  assert.ok(await page.evaluate(id => window.sent.some(m => m.type === 'choose' && m.id === id), fixture.callback.targets[0].id));
  await configure({ callback: { ...fixture.callback, targets: [], incomplete: true, reasons: ['Unknown pointer value'] } });
  assert.ok(await page.getByText('Unknown pointer value', { exact: true }).isVisible(), 'failure reasons must be readable without a hover tooltip');
  await page.screenshot({ path: 'output/playwright/callback-diagnosis.png', fullPage: true });
  assert.ok((await page.locator('.candidates').textContent()).includes('Other targets may exist'));
  assert.ok((await page.locator('.graph').textContent()).includes('No callback targets resolved'));
  const stoppedReason = 'Callback call was not evaluated before analysis stopped; no target resolution is available.';
  const budgetReason = 'Callback analysis budget: 10 seconds; targets may be incomplete.';
  await configure({ callback: { ...fixture.callback, incomplete: true, reasons: [stoppedReason, budgetReason] } });
  assert.ok((await callbackChoice.textContent()).includes('callback_target'), 'partial registration candidates remain selectable');
  await page.getByText('Callback analysis', { exact: true }).click();
  assert.ok(await page.getByText(stoppedReason, { exact: true }).isVisible());
  assert.ok(await page.getByText(budgetReason, { exact: true }).isVisible());
  assert.ok((await page.locator('.candidates').textContent()).includes('Other targets may exist'));
  await page.screenshot({ path: 'output/playwright/callback-deadline.png', fullPage: true });
  await configure({ callback: undefined });
  state.graph = fixture.argumentGraph; state.mode = 'callees';
  preview(state.graph.root.symbolId);
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const argumentTarget = page.locator('[data-node-name="arg_target"] .node-title');
  assert.ok((await argumentTarget.getAttribute('aria-label')).includes('Function argument'));
  assert.equal(await page.locator('[data-node-name="arg_target"]').locator('..').evaluate(node => getComputedStyle(node, '::after').borderTopStyle), 'dotted');
  assert.equal(await argumentTarget.locator('.symbol-icon').evaluate(node => getComputedStyle(node).borderStyle), 'solid', 'argument status does not repurpose the candidate icon');
  assert.ok((await argumentTarget.boundingBox()).height <= 26);
  await argumentTarget.click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('arg_svc(arg_target)'));
  await argumentTarget.focus(); await argumentTarget.press('Space');
  assert.ok((await popup.textContent()).includes('Function argument #1 · via arg_svc'));
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await sourceTarget.textContent(), /void arg_target\(void\)/);
  await popup.locator('.site[data-site]').hover();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.match(await sourceTarget.textContent(), /arg_svc\(arg_target\)/);
  assert.ok((await popup.textContent()).includes('does not prove'));
  assert.equal(await popup.locator('.site-kind[data-kind="argument"]').count(), 1);
  await page.screenshot({ path: 'output/playwright/function-arguments.png', fullPage: true });
  await page.keyboard.press('Escape');
  await argumentTarget.press('Enter');
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'open' && m.id.includes(':argument:'))));
  state.graph = fixture.argumentBothGraph; state.mode = 'both';
  await configure({ callGraphDirection: 'callers-left' });
  const argumentOrigin = page.locator('[data-node-name="arg_origin"]');
  assert.equal((await connector(argumentOrigin)).direction, 0, 'a function passed as an argument is not a call');
  assert.equal(await argumentOrigin.locator('..').evaluate(node => getComputedStyle(node, '::after').borderTopStyle), 'dotted');
  const stored = await connector(page.locator('[data-node-name="arg_store"]'));
  assert.equal(stored.style, 'dotted', 'registration and argument passing together still do not call the function');
  assert.equal(stored.direction, 0);
  const mixedLink = await connector(page.locator('[data-node-name="arg_mixed"]'));
  assert.equal(mixedLink.style, 'solid', 'a call plus an argument keeps the call connector');
  assert.equal(mixedLink.direction, 1);
  const dispatch = page.locator('[data-node-name="arg_dispatch"]');
  const dispatchLink = await connector(dispatch);
  assert.equal(dispatchLink.style, 'dashed');
  assert.equal(dispatchLink.direction, 1);
  assert.notEqual(dispatchLink.color, mixedLink.color);
  await argumentOrigin.locator('.node-title').click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('arg_svc(arg_target)'));
  await page.locator('body').evaluate(node => node.classList.add('vscode-light'));
  assert.equal(await argumentOrigin.locator('..').evaluate(node => getComputedStyle(node, '::after').borderTopColor), 'rgb(38, 127, 153)');
  await configure({ callGraphDirection: 'callees-left' });
  assert.equal(await argumentOrigin.locator('..').evaluate(node => getComputedStyle(node, '::after').borderTopStyle), 'dotted');
  assert.equal((await connector(dispatch)).direction, -1);
  await page.screenshot({ path: 'output/playwright/function-arguments-light-reversed.png', fullPage: true });
  await page.locator('body').evaluate(node => node.classList.remove('vscode-light'));
  await configure({ callGraphDirection: 'callers-left' });
  await relationSelector.selectOption('callers');
  state.graph = fixture.memberGraph; state.accessFilter = 'all';
  preview(state.graph.root.symbolId);
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const memberTitle = page.locator('[data-node-name="Motor.state"] .node-title');
  assert.equal(await memberTitle.locator('.symbol-icon').textContent(), 'v');
  assert.ok((await memberTitle.boundingBox()).height <= 26);
  await memberTitle.focus(); await memberTitle.press('Space');
  assert.ok((await popup.textContent()).includes('Member of Motor'));
  await page.keyboard.press('Escape');
  await page.locator('[data-node-name="motor_run"] .node-title').click();
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('m->state=1'));
  assert.equal(await page.locator('[data-node-name="sensor_run"]').count(), 0);
  assert.equal(await page.getByRole('combobox', { name: 'Variable access' }).count(), 1);
  await page.screenshot({ path: 'output/playwright/member-binding.png', fullPage: true });
  state.graph = fixture.graph;
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  state.graph = fixture.navigation.name; state.mode = 'callees';
  preview(state.graph.root.symbolId);
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const graphArea = page.locator('.graph');
  const relationMenu = page.getByRole('menu', { name: 'Relation options' });
  await graphArea.click({ button: 'right', position: { x: 8, y: 100 } });
  assert.equal(await relationMenu.getByRole('menuitemradio').count(), 0, 'preferences are centralized in Settings');
  await relationMenu.getByRole('menuitem', { name: 'Settings…', exact: true }).click();
  await page.waitForFunction(() => window.sent.filter(m => m.type === 'settings').length >= 2);
  await configure({ calleeSort: 'source' });
  await page.waitForFunction(() => document.querySelector('.graph > .branch > .children > .branch > .node')?.dataset.nodeName === 'zulu');
  assert.deepEqual(await page.locator('.graph > .branch > .children > .branch > .node').evaluateAll(nodes => nodes.map(n => n.dataset.nodeName)), ['zulu', 'alpha']);
  const sentBeforeDrag = await page.evaluate(() => window.sent.length);
  const graphBox = await graphArea.boundingBox();
  await page.mouse.move(graphBox.x + 10, graphBox.y + graphBox.height - 20);
  await page.mouse.down();
  await page.mouse.move(graphBox.x + 90, graphBox.y + graphBox.height - 50, { steps: 5 });
  assert.equal(await graphArea.evaluate(node => node.classList.contains('panning')), true);
  await page.mouse.up();
  assert.equal(await page.locator('.graph > .branch').evaluate(node => node.style.transform), 'translate(80px, -30px)');
  assert.equal(await page.evaluate(() => window.sent.length), sentBeforeDrag, 'panning never sends analysis/navigation messages');
  await configure({ canGoBack: true });
  await page.locator('.graph > .branch > .node > .node-title').focus(); await page.keyboard.press('Backspace');
  assert.equal(await page.locator('.graph > .branch').evaluate(node => node.style.transform), 'translate(80px, -30px)', 'Back preserves canvas pan');
  await page.evaluate(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'revealRoot', id: 'old-root' } })));
  assert.equal(await page.locator('.graph > .branch').evaluate(node => node.style.transform), 'translate(80px, -30px)', 'stale recall reveal is ignored');
  await page.evaluate(id => window.dispatchEvent(new MessageEvent('message', { data: { type: 'revealRoot', id } })), state.graph.root.symbolId);
  assert.equal(await page.locator('.graph > .branch').evaluate(node => node.style.transform), 'translate(0px, 0px)', 'same-root recall reveals its saved symbol');
  await configure({ canGoBack: false });
  assert.equal(await popup.isVisible(), false);
  await graphArea.click({ button: 'right', position: { x: 8, y: 100 } });
  await relationMenu.getByRole('menuitem', { name: 'Reset graph position', exact: true }).click();
  assert.equal(await page.locator('.graph > .branch').evaluate(node => node.style.transform), 'translate(0px, 0px)');
  await page.locator('[data-node-name="pivot"] .node-title').focus();
  await page.keyboard.press('Shift+F10');
  await page.keyboard.press('Escape');
  assert.equal(await relationMenu.isVisible(), false);
  await page.locator('.graph > .branch').evaluate(node => { node.dataset.singleDirection = 'preserved'; });
  await configure({ callGraphDirection: 'callees-left' });
  assert.equal(await page.locator('.graph > .branch').getAttribute('data-single-direction'), 'preserved', 'single-direction views are not rebuilt for orientation changes');
  await configure({ callGraphDirection: 'callers-left' });
  await configure({ calleeSort: 'name' });
  await page.waitForFunction(() => document.querySelector('.graph > .branch > .children > .branch > .node')?.dataset.nodeName === 'alpha');
  await page.getByRole('combobox', { name: 'Relation type' }).selectOption('both');
  await page.locator('.incoming [data-node-name="entry"]').waitFor();
  const centerBox = await page.locator('.dual-root > .node').boundingBox();
  const incomingBox = await page.locator('.incoming [data-node-name="entry"]').boundingBox();
  const outgoingBox = await page.locator('.dual-root > .children:not(.incoming) [data-node-name="alpha"]').boundingBox();
  assert.ok(incomingBox.x + incomingBox.width < centerBox.x, 'callers are left of the selected root');
  assert.ok(outgoingBox.x > centerBox.x + centerBox.width, 'callees are right of the selected root');
  assert.equal(await page.locator('[data-node-name="pivot"]').count(), 1, 'one shared center root');
  const incomingLink = await connector(page.locator('.incoming [data-node-name=entry]'));
  const outgoingLink = await connector(page.locator('.outgoing [data-node-name=alpha]'));
  assert.notEqual(incomingLink.color, outgoingLink.color);
  assert.ok([incomingLink, outgoingLink].every(link => link.width >= 2 && link.direction === 1), 'both sides point from caller to callee');
  await page.locator('.incoming [data-node-name="entry"] .node-title').click();
  await page.locator('.incoming [data-node-name="launch"]').waitFor();
  const deeperCaller = await page.locator('.incoming [data-node-name="launch"]').boundingBox();
  const expandedEntry = await page.locator('.incoming [data-node-name="entry"] .node-title').boundingBox();
  assert.ok(deeperCaller.x + deeperCaller.width < expandedEntry.x, 'deeper callers continue branching left');
  const expandedGraphBox = await page.locator('.dual-root').boundingBox();
  assert.ok(Math.abs(expandedGraphBox.x - graphBox.x - 12) < 2, 'expanded graph stays at the left edge without centering');
  assert.equal(await graphArea.evaluate(node => node.scrollLeft), 0, 'left callers are visible without an initial scroll');
  assert.ok((await page.locator('.code-line.highlight').textContent()).includes('entry(void){pivot();}'), 'incoming click previews caller call site');
  await page.screenshot({ path: 'output/playwright/callers-and-callees.png', fullPage: true });
  const expandedData = JSON.stringify(state.graph);
  await configure({ callGraphDirection: 'callees-left' });
  const reversedRoot = await page.locator('.dual-root > .node').boundingBox();
  const reversedCallee = await page.locator('.outgoing [data-node-name=alpha]').boundingBox();
  const reversedCaller = await page.locator('.incoming [data-node-name=entry]').boundingBox();
  assert.ok(reversedCallee.x + reversedCallee.width < reversedRoot.x, 'callees can be placed on the left');
  assert.ok(reversedCaller.x > reversedRoot.x + reversedRoot.width, 'callers can be placed on the right');
  const nestedCallee = await page.locator('.outgoing [data-node-name=nav_leaf]').boundingBox();
  const nestedCaller = await page.locator('.incoming [data-node-name=launch]').boundingBox();
  assert.ok(nestedCallee.x + nestedCallee.width < reversedCallee.x, 'nested callees expand left');
  assert.ok(nestedCaller.x > reversedCaller.x + reversedCaller.width, 'nested callers expand right');
  for (const [name, original] of [['launch', incomingLink], ['nav_leaf', outgoingLink]]) {
    const link = await connector(page.locator(`[data-node-name="${name}"]`));
    assert.equal(link.direction, -1, 'nested call arrows follow the reversed layout');
    assert.equal(link.color, original.color, 'call colors keep their meaning after reversal');
  }
  assert.equal(JSON.stringify(state.graph), expandedData, 'orientation preserves expanded graph data');
  assert.equal(await graphArea.evaluate(node => node.scrollLeft), 0);
  assert.ok(Math.abs((await page.locator('.dual-root').boundingBox()).x - graphBox.x - 12) < 2, 'reversed graph is left aligned');
  await page.screenshot({ path: 'output/playwright/callees-left-callers-right.png', fullPage: true });
  await page.locator('.outgoing [data-node-name=alpha] .node-title').click();
  await page.waitForFunction(() => window.pendingBridge === 0);
  assert.equal(state.context.location.start, state.graph.root.children.find(node => node.name === 'alpha').location.start,
    'reversed callee click previews its definition');
  await configure({ callGraphDirection: 'callers-left' });
  assert.equal(JSON.stringify(state.graph), expandedData);
  await configure({ contextLayout: 'separate' });
  await page.waitForFunction(() => document.querySelector('.context').hidden);
  assert.equal(await divider.isVisible(), false);
  const combinedRelationBox = await page.locator('.relation').boundingBox();
  assert.ok(combinedRelationBox.width > 1400, 'separate mode gives Relation the full width');
  assert.ok(await graphArea.isVisible(), 'separate mode retains the Relation graph');
  const contextPage = await browser.newPage({ viewport: { width: 450, height: 600 } });
  contextPage.on('pageerror', error => errors.push(String(error)));
  await contextPage.addInitScript(() => {
    window.sent = [];
    window.acquireVsCodeApi = () => ({ postMessage(message) { window.sent.push(message); } });
  });
  await contextPage.goto(`http://127.0.0.1:${server.address().port}/context`);
  await contextPage.evaluate(context => window.dispatchEvent(new MessageEvent('message', { data: { type: 'context', context } })), state.context);
  assert.equal(await contextPage.locator('.relation').count(), 0);
  assert.equal(await contextPage.getByRole('combobox', { name: 'Search symbols', exact: true }).count(), 0);
  assert.equal(await contextPage.getByRole('button', { name: 'Search symbols', exact: true }).count(), 0);
  assert.ok(await contextPage.locator('.syntax-function').count() > 0, 'separate Context retains syntax colors');
  await contextPage.locator('.code-line.highlight .syntax-function').first().click();
  assert.ok(await contextPage.evaluate(() => window.sent.some(m => m.type === 'navigateContext')), 'separate Context navigates with the shared protocol');
  await contextPage.screenshot({ path: 'output/playwright/separate-context.png', fullPage: true });
  await page.screenshot({ path: 'output/playwright/separate-relation.png', fullPage: true });
  const showContext = context => contextPage.evaluate(context => window.dispatchEvent(new MessageEvent('message', { data: { type:'context',context } })), context);
  await showContext({...state.context,gitId:12});
  assert.ok(await contextPage.evaluate(()=>!window.sent.some(m=>m.type==='contextFlow')));
  await contextPage.getByRole('button',{name:'흐름도',exact:true}).click();
  const flowQuery=await contextPage.evaluate(()=>window.sent.at(-1));
  assert.equal(flowQuery.type,'contextFlow');
  await showContext({...state.context,gitId:13});
  const respond=message=>contextPage.evaluate(message=>window.dispatchEvent(new MessageEvent('message',{data:message})),message);
  const flow={parents:[[{name:'upstream',site:state.context.location,location:state.context.location}]],current:{name:'focus_fn',location:state.context.location},children:[],stop:'end'};
  await respond({...flowQuery,type:'contextFlowResult',flow});
  assert.equal(await contextPage.getByText('focus_fn').count(),0,'discard obsolete replies');
  await respond({...await contextPage.evaluate(()=>window.sent.at(-1)),type:'contextFlowResult',flow});
  await contextPage.getByText('upstream',{exact:true}).click();
  assert.equal(await contextPage.evaluate(()=>window.sent.at(-1).type),'openContextFlow');
  await contextPage.locator('.flow-line').first().click();
  assert.equal(await contextPage.evaluate(()=>window.sent.at(-1).site),true);
  await contextPage.getByRole('button',{name:'코드',exact:true}).click();
  assert.ok(await contextPage.locator('.code-line.highlight').isVisible());
  await contextPage.close();
  await configure({ contextLayout: 'combined' });
  await page.waitForFunction(() => !document.querySelector('.context').hidden);
  assert.equal(await divider.isVisible(), true);
  for (const contextLayout of ['combined-keep-left-sidebar', 'combined-center', 'combined-keep-right-sidebar', 'combined-full-width']) {
    await configure({ contextLayout });
    assert.equal(await page.locator('.context').isVisible(), true);
    assert.equal(await page.locator('.relation').isVisible(), true);
    assert.ok(await graphArea.isVisible(), 'combined mode restores the Relation graph');
    assert.equal(await divider.isVisible(), true);
  }
  await configure({ contextLayout: 'combined' });
  assert.equal(await graphArea.evaluate(g => g.scrollTop), 0, 'short graphs keep their top alignment');
  const many = (node, prefix) => Array.from({ length: 40 }, (_, n) => ({
    ...node, key: prefix + n, symbolId: prefix + n, name: prefix + n
  }));
  const callers = many(fixture.navigation.both.callers[0], 'task_');
  const callees = many(fixture.navigation.both.root.children[0], 'handler_');
  const checkRootHeight = async () => {
    const offset = await graphArea.evaluate(g => {
      const root = g.querySelector(':scope > .branch > .node').getBoundingClientRect();
      return root.top + root.height / 2 - g.getBoundingClientRect().top - g.clientHeight / 2;
    });
    assert.ok(Math.abs(offset) <= 1, `root is ${offset}px from the vertical center`);
    assert.equal(await graphArea.evaluate(g => g.scrollLeft), 0);
  };
  preview(fixture.graph.root.symbolId);
  await configure({ mode: 'callers', graph: { root: { ...fixture.graph.root, children: callers.slice(0, 1) } } });
  await configure({ graph: { root: { ...fixture.graph.root, children: callers.slice(0, 20) } } });
  await checkRootHeight();
  await configure({ graph: { root: { ...fixture.graph.root, children: callers } } });
  await checkRootHeight();
  await graphArea.evaluate(g => { g.scrollTop = 45; });
  await configure({ graph: { root: { ...state.graph.root, children: callers.slice(0, -1) } } });
  assert.equal(await graphArea.evaluate(g => g.scrollTop), 45, 'same-root redraw keeps the manual scroll');
  await page.setViewportSize({ width: 1450, height: 390 });
  await configure({ mode: 'callees', graph: { root: { ...fixture.navigation.both.root, children: callees } } });
  await checkRootHeight();
  await configure({ mode: 'both', graph: { root: { ...fixture.graph.root, children: callees }, callers: callers.slice(0, 5) } });
  await checkRootHeight();
  await page.screenshot({ path: 'output/playwright/centered-root.png' });
  await configure({ callGraphDirection: 'callees-left' });
  await checkRootHeight();
  await page.setViewportSize({ width: 760, height: 390 });
  const wideSide = [{ ...callers[0], children: [{ ...callers[1], name: 'Application_MainTaskWrapper',
    children: [{ ...callers[2], name: 'Application_Scheduling_Startup' }] }] }, ...callers.slice(3)];
  for (const side of [wideSide.slice(0, 1), wideSide]) {
    await configure({ callGraphDirection: 'callers-left', graph: { ...fixture.navigation.both, callers: side } });
    const viewport = await graphArea.boundingBox();
    const rootBox = await page.locator('.dual-root > .node').boundingBox();
    assert.ok(rootBox.x >= viewport.x && rootBox.x + rootBox.width <= viewport.x + viewport.width + 1,
      'a deep branch must not push the search result off screen');
    if (side.length === 1) assert.equal(await graphArea.evaluate(g => g.scrollTop), 0);
    else assert.ok(Math.abs(rootBox.y + rootBox.height / 2 - viewport.y - viewport.height / 2) <= 1);
  }
  await page.setViewportSize({ width: 1450, height: 700 });
  await configure({ callGraphDirection: 'callers-left' });
  state.graph = fixture.graph; state.mode = 'references';
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), state);
  const prefix = '/* 한글 😀 */ ';
  const unicodePreview = { ...state.context, firstLine: 120, text: prefix + 'state++;\r', tokens: [[
    { text: prefix, kind: 'comment' }, { text: 'state', kind: 'variable' }, { text: '++;\r', kind: 'plain' }
  ]] };
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), { ...state, context: unicodePreview });
  await page.locator('.context .syntax-variable').click();
  const unicodeNavigation = await page.evaluate(() => window.sent.filter(m => m.type === 'navigateContext').at(-1));
  assert.equal(unicodeNavigation.line, 120, 'Context uses original file line numbers');
  assert.equal(unicodeNavigation.column, prefix.length, 'Context columns use UTF-16 including emoji');
  assert.equal(unicodeNavigation.text, prefix + 'state++;', 'CRLF lines match VS Code line text');
  const manyCandidates = Array.from({ length: 80 }, (_, i) => ({ id: `port-${i}`, name: 'PORT_READY', location: { uri: `file:///workspace/portable/port-${i}/portmacro.h`, line: 10 } }));
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), { ...state, graph: undefined, context: undefined, candidates: manyCandidates });
  const chooser = page.getByRole('combobox', { name: 'Select definition' });
  assert.equal(await chooser.count(), 1, 'many definitions use a single compact chooser');
  assert.ok((await page.locator('.candidates').boundingBox()).height <= 36);
  assert.ok((await page.locator('.graph').boundingBox()).height > 500, 'candidate list preserves graph space');
  assert.ok((await chooser.locator('option').nth(2).textContent()).includes('port-1/portmacro.h'));
  assert.ok((await page.locator('.relation .pane-heading').textContent()).includes('PORT_READY'));
  await chooser.click();
  assert.equal(await page.evaluate(state => {
    const selector = document.activeElement;
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } }));
    return selector.isConnected && document.activeElement === selector;
  }, { ...state, graph: undefined, context: undefined, candidates: manyCandidates, fileCount: 10 }), true, 'index updates preserve the definition chooser');
  await page.keyboard.press('Escape');
  await chooser.selectOption('port-1');
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'choose' && m.id === 'port-1')));
  await page.evaluate(state => window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })),
    { ...state, graph: undefined, candidates: [{ ...manyCandidates[0], definition: false }, { ...manyCandidates[1], definition: true }] });
  const mixed = page.getByRole('combobox', { name: 'Select symbol', exact: true });
  assert.equal(await mixed.count(), 1);
  assert.match(await mixed.locator('option').nth(1).textContent(), /declaration/);
  assert.match(await mixed.locator('option').nth(2).textContent(), /definition/);
  await page.setViewportSize({ width: 520, height: 700 });
  const narrowSlots = await savedSymbols.boundingBox();
  assert.ok(narrowSlots && narrowSlots.x >= 0 && narrowSlots.x + narrowSlots.width <= 520, 'five slots remain together in a narrow toolbar');
  const narrowHelp = await page.getByRole('button', { name: 'Help · 사용법', exact: true }).boundingBox();
  assert.ok(narrowHelp && narrowHelp.x >= 0 && narrowHelp.x + narrowHelp.width <= 520, 'Help remains visible in a narrow toolbar');
  assert.ok(await page.locator('.context').isVisible());
  assert.ok(await page.locator('.relation').isVisible());
  assert.equal(await divider.isVisible(), false);
  await page.setViewportSize({ width: 900, height: 500 });
  await configure({issues:fixture.limitNotices, issueCount:43443,noticeLimits:[{cause:'Caller contexts',files:2,example:'driver.c L3 · open'}],noticeCounts:{syntax:43440,callback:2,failed:1,macro:0,build:0,other:0}});
  assert.equal(await page.locator('footer summary').textContent(), 'Analysis notices: 43443');
  await page.locator('footer summary').click();
  assert.match(await page.locator('footer details').textContent(), /C syntax.*43440/);
  assert.match(await page.locator('footer details').textContent(), /Callbacks.*2/);
  assert.match(await page.locator('footer details').textContent(), /Source failures.*1/);
  assert.match(await page.locator('footer details').textContent(), /Caller contexts.*2 files.*driver.c L3/);
  await configure({noticeLimits:[{cause:'Caller contexts',files:2,omitted:true,example:'driver.c L3 · open'},{cause:'Pointer aliases',files:0,omitted:true}]});
  assert.match(await page.locator('footer details').textContent(), /Caller contexts · at least 2 files · driver.c L3/);
  assert.match(await page.locator('footer details').textContent(), /Pointer aliases · Locations omitted/);
  await configure({noticeLimits:[{cause:'Caller contexts',files:70,samplesOmitted:true,example:'driver.c L3 · open'}]});
  assert.match(await page.locator('footer details').textContent(), /Caller contexts · 70 files · driver.c L3 · open · Additional examples omitted/);
  assert.match(await page.locator('footer pre').textContent(), /update.*Callback mutation limit/);
  assert.match(await page.locator('footer pre').textContent(), /stage=propagation.*evaluations=/s);
  assert.match(await page.locator('footer pre').textContent(), /first omitted=.*data\[256\]/);
  assert.match(await page.locator('footer pre').textContent(), /update.*runs=\d+.*cache hits=\d+/);
  await page.screenshot({path:'output/playwright/callback-limit-locations.png',fullPage:true});
  await configure({inputNotices:17});
  assert.equal(await page.locator('footer summary').textContent(), 'Analysis notices: 43443 · 17 in verified build inputs');
  await configure({issues:[],issueCount:0,inputNotices:undefined,noticeCounts:undefined,noticeLimits:undefined});
  const MiB = 1024 * 1024, at = Date.now();
  const memory = used => ({ at, heapUsed: used * MiB, heapLimit: 2048 * MiB, external: 128 * MiB });
  const diagnostics = { environment: 'linux x64 · wsl · VS Code test', host: memory(180), worker: {
    run: '1:2', phase: 'idle', sample: memory(900), peakHeap: 1300 * MiB,
    phases: { sources: { before: memory(20), after: memory(240) }, macros: { before: memory(240), after: memory(1100) }, callbacks: { before: memory(1100), after: memory(900) }, transfer: { before: memory(900), after: memory(900) } },
    counts: { files: 1820, sourceChars: 6000000, references: 82000, programs: 12000, macroFiles: 420 }
  } };
  await configure({diagnostics:{...diagnostics,index:{deferredUpdate:{at:at+3_600_000,files:3},callbackAnalysis:{paused:false,running:false}}}});
  assert.equal(await page.getByText('Relations pending · 3 changed C/H file(s)',{exact:true}).count(),1);
  const updateNow=page.getByRole('button',{name:'Update now',exact:true});
  assert.ok(await updateNow.isVisible());
  assert.ok(await page.getByRole('button',{name:'Stop local',exact:true}).isHidden());
  await updateNow.click();
  assert.ok(await page.evaluate(()=>window.sent.some(message=>message.type==='localResume')));
  for(const basicWaitReason of ['unsaved-sources','cache-rebuild-required','worker-unavailable']) {
    await configure({diagnostics:{...diagnostics,index:{deferredUpdate:{at:at+3_600_000,files:3},basicWaitReason,callbackAnalysis:{paused:false,running:false}}}});
    assert.ok(await updateNow.isDisabled(), 'Update now respects '+basicWaitReason);
  }
  await configure({diagnostics:{...diagnostics,index:{rebuildRequired:'session-files',basicWaitReason:'indexing',
    deferredUpdate:{at,files:1263},callbackAnalysis:{paused:true,running:false}}}});
  const repair=page.locator('.local-progress').getByRole('button',{name:'Rebuild index',exact:true});
  assert.ok(await repair.isVisible());
  assert.match(await page.locator('.local-summary').innerText(),/Temporary index files.*1263/);
  await repair.click();
  assert.equal(await page.evaluate(()=>window.sent.at(-1)?.type),'refresh');
  await configure({diagnostics:{...diagnostics,index:{callbackAnalysis:{
    paused:false,running:false,limited:true,macroFiles:3,callbackFiles:1
  }}}});
  assert.ok(await page.getByText('Macros limited in 3 files · Callbacks limited in 1 file',{exact:true}).isVisible());
  await configure({diagnostics:{...diagnostics,index:{callbackAnalysis:{
    paused:false,running:false,limited:true,callbackFiles:14,locationsOmitted:true
  }}}});
  assert.ok(await page.getByText('Callbacks limited in at least 14 files',{exact:true}).isVisible());
  await configure({diagnostics:{...diagnostics,index:{callbackAnalysis:{
    paused:false,running:false,limited:true,callbackFiles:70,samplesOmitted:true
  }}}});
  assert.ok(await page.getByText('Callbacks limited in 70 files',{exact:true}).isVisible());
  for(const [paused,limited,outcome,label,action] of [
    [false,true,'work','Local analysis limited','Re-run local'],
    [false,true,'completed','Local analysis limited','Re-run local'],
    [false,false,'cancelled','Local analysis interrupted','Retry local'],
    [false,true,'memory','Local analysis interrupted','Retry local'],
    [true,false,'cancelled','Local analysis paused','Resume local']
  ]) {
    await configure({diagnostics:{...diagnostics,index:{callbackAnalysis:{paused,running:false,limited,progress:{outcome}}}}});
    assert.equal(await page.getByText(label,{exact:true}).count(),1);
    const actionButton=page.getByRole('button',{name:action,exact:true});assert.ok(await actionButton.isVisible());
    if(action==='Re-run local')assert.match(await actionButton.getAttribute('title'),/same analysis limits/);
  }
  diagnostics.index = { sessionStartedAt: at - 30000, rebuildCount: 5, sourceParses: 1820, relationPasses: 5,
    cache: { state: 'incompatible', reason: 'analysis-version', version: 2, savedVersion: 1, restored: 0, saved: 0 },
    lastSourceEvent: { at: at - 2000, kind: 'editor-close' },
    rebuilds: Array.from({ length: 5 }, (_, i) => ({ number: i + 1, at: at - 10000, finishedAt: at - 5000,
      reason: i === 4 ? 'configuration' : 'startup', settings: i === 4 ? ['include'] : undefined, outcome: 'completed',
      files: { searchResults: 1820, selected: 1820, discoveryComplete: true, indexed: 1820, failed: 0, missing: 0 } })) };
  await configure({ diagnostics, status: 'Index ready' });
  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  const diagnosticDialog = page.getByRole('dialog', { name: 'Memory diagnostics' });
  assert.ok(await diagnosticDialog.isVisible());
  assert.doesNotMatch(await diagnosticDialog.textContent(), /Additional callback analysis/);
  await configure({ diagnostics: { ...diagnostics,
    navigation: { pending: 2, oldestKind: 'graph', oldestMs: 2200, lastGraphMs: 80, lastSelectionMs: 15, maxGraphMs: 4100 } } });
  assert.match(await diagnosticDialog.textContent(), /2 pending.*graph.*2200 ms.*80 ms.*15 ms.*4100 ms/);
  await configure({diagnostics:{...diagnostics,index:{...diagnostics.index, sourceSearchReady:true,sourceUpdatedAt:at,
    basicReady:true,directOnly:true,basicWaitReason:'unsaved-sources',detailedCurrent:false,
    deferredUpdate:{at:at+3600000,files:19}}}});
  const editingStatus=await diagnosticDialog.textContent();
  assert.match(editingStatus,/Local search and Ask About Code: ready.*Last source update/);
  assert.match(editingStatus,/Basic navigation: ready.*direct calls and references/);
  assert.match(editingStatus,/Save.*detailed analysis/);
  assert.equal(await page.getByText('Direct navigation ready · Details pending · 19 changed C/H file(s)',{exact:true}).count(),1);
  assert.ok(await updateNow.isDisabled());
  await configure({ diagnostics, linkMaps:mapStatus, inputNotices:17, issueCount:4001, status: 'Partial index: local analysis paused. Resume local analysis to retry.' });
  const limitedDiagnostics = {
    ...diagnostics,
    worker:{ ...diagnostics.worker,callbackLevels:{
      basic:{ready:true,files:551,registrations:79,candidates:7,elapsedMs:1800},
      ordered:{stage:'propagation',outcome:'work',functionsDone:4203,functionsTotal:4203,evaluations:70002},
      queue:{outcome:'work',checks:1204,runs:27,added:2,limited:1,limits:{depth:1}}
    }},
    host: { ...diagnostics.host, processRss: 655 * MiB },
    analysisEngine: { at, rss: 722 * MiB }, contextEngine: { at, rss: 1038 * MiB },
    status: 'Partial index: analysis limits reached. See Analysis notices. · Basic navigation: build membership unknown',
    build: { label: 'build_ebsc.sh · No usable C commands', state: 'partial', selected: true, candidates: 2, resolved: 0, unresolved: 0, usable: 0, reason: 'Cannot evaluate a Make recipe statically · Makefile:12' },
    index: { ...diagnostics.index, indexedFiles: 5034, basicReady: true, detailedCurrent: true, callbackAnalysis: {
      paused: false, running: false, limited: true, macroFiles: 4, callbackFiles: 70, samplesOmitted:true, callbackTargetStorageLimit: 1048576,
      progress:{stage:'propagation', elapsedMs:500, round:2, maxRounds:12, functionsDone:10, functionsTotal:10, evaluations:20,
        callbackRecovery:{functions:3, batches:4, work:12600}}
    } }
  };
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), limitedDiagnostics);
  const report = await diagnosticDialog.textContent();
  assert.match(report, /Extension host RSS \(shared\): 655.0 MiB/);
  assert.match(report, /Analysis engine RSS: 722.0 MiB/);
  assert.match(report, /AI context engine RSS: 1038.0 MiB/);
  assert.doesNotMatch(report, /local analysis paused/i);
  assert.match(report, /5034 indexed files/);
  assert.match(report, /Level 1.*79 registrations/);
  assert.match(report, /Level 2.*7 candidate links.*551 files.*1,800 ms/);
  assert.match(report, /Level 3.*work limit.*70,002 evaluations/);
  assert.match(report, /Queue tracing.*2 additional links.*1,204 checks.*1 limited/);
  assert.match(report, /Basic navigation remains available/);
  assert.match(report, /Depth or recursion 1/);
  for (const [detail,label] of [['disabled','disabled'],['cached','reused cached results'],['pending','waiting for build inputs']]) {
    const state={...limitedDiagnostics,worker:{...limitedDiagnostics.worker,callbackLevels:{detail}},
      index:{...limitedDiagnostics.index,directOnly:true}};
    await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), state);
    const text=await diagnosticDialog.textContent();
    assert.ok(text.includes('Level 3 · '+label),detail);
    assert.doesNotMatch(text,/Basic navigation remains available|70,002 evaluations|Queue tracing/);
  }
  assert.match(report, /Macro expansion limited in 4 files/);
  assert.match(report, /Callback propagation reached the project storage limit of 1,048,576/);
  assert.match(report, /Callback analysis limited in 70 files/);
  assert.match(report, /64 callback examples.*all affected files/i);
  assert.match(report, /Additional callback analysis.*3 functions.*4 batches.*12,600 work units/);
  assert.match(report, /build_ebsc\.sh.*0 usable commands.*Make recipe statically/);
  assert.match(report, /MAP \+ \.d.*9 compiled C files.*15 included headers.*7 linked sources.*12 linked symbols/);
  assert.match(report, /Save the file.*rebuild.*Rescan/);
  assert.match(report, /Stale dependency files/);
  assert.match(report, /File notices in verified build inputs: 17 · Total notices: 4001/);
  const continued = { ...diagnostics, status:'Index ready · Callback candidates after ordered analysis limits. See Diagnostics.',
    index:{ ...diagnostics.index, basicReady:true, detailedCurrent:true, callbackAnalysis: {
      paused:false, running:false, limited:false, callbackFiles:70, fallback:{sites:12,withTargets:7,added:3}
    } } };
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), continued);
  const restoredCoverage = await diagnosticDialog.textContent();
  assert.match(restoredCoverage, /Ordered callback analysis reached a limit in 70 files/);
  assert.match(restoredCoverage, /Candidate analysis.*12 call sites checked.*3 additional target links.*5 without a target/);
  assert.doesNotMatch(restoredCoverage, /Callback analysis limited in|current \(partial\)/);
  assert.ok(await page.getByRole('button', {name:'Re-run local',exact:true}).isHidden());
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), limitedDiagnostics);
  const chooseBuild = diagnosticDialog.getByRole('button', { name: 'Choose compiler settings…' });
  await chooseBuild.focus();
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), limitedDiagnostics);
  assert.ok(await chooseBuild.evaluate(node => document.activeElement === node));
  await chooseBuild.click();
  assert.equal(await diagnosticDialog.isVisible(), false);
  assert.ok(await page.evaluate(() => window.sent.some(message => message.type === 'selectBuildConfiguration')));
  await configure({ diagnostics, linkMaps:undefined, inputNotices:undefined, issueCount:0, status: 'Index ready' });
  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  assert.doesNotMatch(await diagnosticDialog.textContent(),/15 included headers|Stale dependency files/);
  const queued = { ...diagnostics, index: { ...diagnostics.index, deferredUpdate:{
    at:at+3_600_000, files:1099, folders:[{folder:'build/review',files:1013},{folder:'build/lab',files:83},{folder:'project/src',files:3}] } } };
  await configure({diagnostics:queued});
  assert.match(await diagnosticDialog.textContent(), /build\/review · 1013.*build\/lab · 83.*project\/src · 3/);
  await diagnosticDialog.getByRole('button', { name:'Review excluded folders…' }).click();
  assert.equal(await diagnosticDialog.isVisible(),false);
  assert.ok(await page.evaluate(()=>window.sent.some(message=>message.type==='reviewExclusions')));
  const oversized = { ...diagnostics, index: { ...diagnostics.index, basicReady:false, fileLimitReached:true,
    rebuildRequired:'source-limit', basicWaitReason:'source-limit', metadataLimitBytes:32*MiB,
    cache:{state:'blocked',reason:'source-metadata-limit',version:38,savedVersion:34,restored:0,saved:0} } };
  await configure({ diagnostics:oversized });
  const reviewScope = page.getByRole('button', {name:'Review exclusions',exact:true});
  assert.ok(await reviewScope.isVisible());
  await page.evaluate(()=>{ window.sent.length=0; });
  await reviewScope.click();
  assert.ok(await page.evaluate(()=>window.sent.some(message=>message.type==='reviewExclusions')));
  await page.getByRole('button',{name:'Diagnostics',exact:true}).click();
  assert.match(await diagnosticDialog.textContent(), /32 MiB.*[Cc]ache.*[Ee]xclude/);
  assert.match(await diagnosticDialog.textContent(), /Analysis v38 \/ saved v34/);
  assert.equal(await diagnosticDialog.getByRole('button',{name:'Review excluded folders…'}).count(),1);
  await diagnosticDialog.getByRole('button',{name:'Index without saving'}).click();
  assert.ok(await page.evaluate(()=>window.sent.some(message=>message.type==='indexPartial')));
  assert.equal(await diagnosticDialog.isVisible(),false);
  await configure({diagnostics});
  await page.getByRole('button',{name:'Diagnostics',exact:true}).click();
  assert.doesNotMatch(await diagnosticDialog.textContent(), /Index without saving|source metadata limit/);
  assert.doesNotMatch(await diagnosticDialog.textContent(), /build\/review/);
  const interruptedDiagnostics = { ...diagnostics, status: 'Partial index: callback analysis interrupted. See Analysis notices.',
    index: { ...diagnostics.index, basicReady: true, detailedCurrent: true,
      callbackAnalysis: { paused: false, running: false, interrupted: true, progress: { outcome: 'completed',
        stage: 'registrations', elapsedMs: 20, functionsDone: 2, functionsTotal: 2, evaluations: 5 } } } };
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), interruptedDiagnostics);
  assert.match(await diagnosticDialog.textContent(), /Detailed results: current \(partial\).*Local analysis: previous results interrupted/);
  assert.ok(await page.getByRole('button', { name: 'Retry local', exact: true }).isVisible());
  for (const [basicReady, detailedCurrent, failedSources, limited, basicWaitReason, label, fileLimitReached = false, workerError] of [
    [false, true, 2, false, 'source-failed', 'Basic navigation: blocked · Detailed results: current (partial)'],
    [false, false, 0, false, 'source-update', 'Basic navigation: preparing · Detailed results: pending or partial'],
    [true, true, 0, true, undefined, 'Basic navigation: ready · Detailed results: current (partial)'],
    [true, true, 0, false, undefined, 'Basic navigation: ready · Detailed results: current (partial)', true],
    [false, true, 0, false, 'worker-unavailable', 'Basic navigation: blocked · Detailed results: current (partial)', false, 'Synthetic Worker stopped'],
    [false, false, 0, false, 'cache-rebuild-required', 'Basic navigation: blocked · Detailed results: pending or partial'],
    [true, true, 0, false, undefined, 'Basic navigation: ready · Detailed results: current']
  ]) {
    Object.assign(diagnostics.index, { basicReady, detailedCurrent, failedSources, basicWaitReason, fileLimitReached,
      callbackAnalysis: { paused: false, running: false, limited } });
    diagnostics.workerError = workerError;
    await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), diagnostics);
    assert.equal(await diagnosticDialog.getByText(label, { exact: true }).count(), 1);
    if (failedSources) {
      assert.match(await diagnosticDialog.textContent(), /Source failures: 2/);
      assert.match(await diagnosticDialog.textContent(), /Some source files failed to index/);
    } else assert.doesNotMatch(await diagnosticDialog.textContent(), /Source failures:/);
  }
  // Keep the following memory-incident fixture independent of readiness cases.
  for (const key of ['basicReady', 'detailedCurrent', 'failedSources', 'basicWaitReason', 'fileLimitReached', 'callbackAnalysis']) delete diagnostics.index[key];
  delete diagnostics.workerError;
  assert.match(await diagnosticDialog.textContent(), /Disk cache: incompatible \(analysis-version\)/);
  assert.match(await diagnosticDialog.textContent(), /Analysis v2 \/ saved v1/);
  delete diagnostics.index.cache; // Keep the existing memory-incident fixture independent of this compatibility case.
  assert.match(await diagnosticDialog.textContent(), /Last rebuild: #5.*Analysis settings changed \(include\)/);
  assert.match(await diagnosticDialog.textContent(), /Search results: 1820 · Selected: 1820 · Indexed: 1820 · Failed: 0 · Unaccounted: 0 · Discovery: finished/);
  await diagnosticDialog.getByText('Rebuild history and source activity', { exact: true }).click();
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), diagnostics);
  assert.equal(await diagnosticDialog.locator('details').getAttribute('open'), '', 'history stays open during measurement refresh');
  assert.match(await diagnosticDialog.textContent(), /Source parses: 1820.*Relation passes: 5/);
  await diagnosticDialog.getByText('Rebuild history and source activity', { exact: true }).click();
  assert.match(await diagnosticDialog.textContent(), /900\.0 MiB/);
  assert.match(await diagnosticDialog.textContent(), /1228\.8 MiB/);
  await diagnosticDialog.getByRole('button', { name: 'Report issue', exact: true }).click();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'reportIssue' && Object.keys(m).length === 1)), 'report action sends no source or diagnostic payload');
  await diagnosticDialog.getByRole('button', { name: 'Refresh' }).click();
  assert.ok(await page.evaluate(() => window.sent.some(m => m.type === 'diagnostics')));
  await page.keyboard.press('Escape');
  assert.equal(await diagnosticDialog.isVisible(), false);
  diagnostics.worker.firstLimit = { phase: 'callbacks', sample: memory(1300) };
  await configure({ diagnostics, status: 'Partial index: memory budget reached. Narrow Include/Exclude, then Rebuild index.' });
  assert.ok(await diagnosticDialog.isVisible(), 'memory incidents open the photographable summary automatically');
  await diagnosticDialog.getByRole('button', { name: 'Close' }).focus();
  await page.evaluate(diagnostics => window.dispatchEvent(new MessageEvent('message', { data: { type: 'diagnostics', diagnostics } })), diagnostics);
  assert.equal(await diagnosticDialog.getByRole('button', { name: 'Close' }).evaluate(node => node === document.activeElement), true, 'live metrics preserve controls and focus');
  await page.screenshot({ path: 'output/playwright/memory-diagnostics.png' });
  const diagnosticSize = await diagnosticDialog.evaluate(node => ({ scroll: node.scrollHeight, client: node.clientHeight }));
  assert.ok(diagnosticSize.scroll <= diagnosticSize.client, `summary fits a 900x500 photo without scrolling: ${JSON.stringify(diagnosticSize)}`);
  await diagnosticDialog.getByRole('button', { name: 'Close' }).click();
  await configure({ diagnostics });
  assert.equal(await diagnosticDialog.isVisible(), false, 'dismissing the same incident is respected');
  diagnostics.worker.phases = { sources: diagnostics.worker.phases.sources, build: { before: memory(240), after: memory(1300) } };
  diagnostics.worker.firstLimit = { phase: 'build', sample: { ...memory(1300), at: at + 1 } };
  await configure({ diagnostics });
  assert.match(await diagnosticDialog.textContent(), /First Worker heap limit hit: Build preprocessing/);
  assert.match(await diagnosticDialog.getByRole('row').filter({ hasText: 'Build preprocessing' }).textContent(), /1300\.0 MiB/);
  assert.doesNotMatch(await diagnosticDialog.textContent(), /In progress/);
  await diagnosticDialog.getByRole('button', { name: 'Close' }).click();
  diagnostics.workerError = 'Worker terminated due to reaching memory limit: JS heap out of memory';
  await configure({ diagnostics });
  assert.ok(await diagnosticDialog.isVisible());
  assert.match(await diagnosticDialog.textContent(), /Worker stopped/);
  assert.match(await diagnosticDialog.textContent(), /Last Worker sample/);
  await diagnosticDialog.getByRole('button', { name: 'Close' }).click();
  await writeFile('test-results/ui.json', JSON.stringify({ passed: true, functionArguments: true, checks: ['Settings entry point for sorting and layout', 'background panning without extension messages', 'reversible dual graph geometry and whole-graph left alignment', 'separate Context syntax/navigation and combined restoration', 'Context click coordinates and drag selection', 'Context UTF-16 and CRLF coordinates', 'variable filters R/W/RW/address', 'variable badges preserve one-line height', 'variable click and popup preview exact use sites', 'variable access colors in dark/light themes', 'function mode preserved', '500-ms stationary hover with movement reset and leave cancellation', 'single-site click respects hover delay, grouped sites open immediately and retain their build context', 'popup tint and condition syntax in dark/light themes', 'single-line graph nodes', 'hover popup without layout shift', 'Context selected call and symbol', 'syntax colors in dark/light themes', 'keyboard popup access and Escape', 'root preserved', 'variable icon', 'keyboard expansion/collapse/special', 'explicit source open', 'lock toggle', 'split resize', 'narrow layout', '80 candidates keep graph space and distinguish paths'], errors }, null, 2));
  assert.deepEqual(errors, []);
  console.log('Browser UI checks passed, including Settings-based preferences, reversible branches and left-aligned graphs');
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
