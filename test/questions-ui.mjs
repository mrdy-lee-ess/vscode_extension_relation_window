import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

assert.ok(existsSync('dist/questions.js') && existsSync('dist/questions.css'), 'bundle the questions view');
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  const page=await browser.newPage({viewport:{width:268,height:240}});
  await page.evaluate(()=>{
    window.sent=[];
    window.acquireVsCodeApi=()=>({postMessage:message=>window.sent.push(message),
      getState:()=>window.draft,setState:value=>window.draft=value});
  });
  await page.addStyleTag({path:'dist/questions.css'});
  await page.addScriptTag({path:'dist/questions.js'});
  const post=data=>page.evaluate(data=>window.dispatchEvent(new MessageEvent('message',{data})),data);
  const sent=()=>page.evaluate(()=>window.sent);
  const current='Rack Close 조건은?', old='전압 < 10 && a > b?', edit=old+' 충전 중';
  const items=[current,old,'<img src="invalid" onerror="window.bad=true">'];
  await post({type:'questions',questions:items,active:false});
  assert.deepEqual(await sent(),[{type:'ready'}]);
  assert.equal(await page.locator('img').count(),0);
  const input=page.getByRole('textbox');
  await page.getByText(old,{exact:true}).click();
  assert.equal(await input.inputValue(),old);
  assert.equal(await page.getByText(current,{exact:true}).count(),1);
  await input.fill(edit);
  await input.dispatchEvent('keydown',{key:'Enter',isComposing:true,bubbles:true});
  assert.equal((await sent()).length,1,'Korean composition must not submit');
  await input.press('Enter');
  assert.deepEqual((await sent()).at(-1),{type:'search',text:edit});
  await post({type:'questions',questions:[edit,...items],active:true});
  await input.fill('다음 질문');
  await post({type:'finished',text:edit,ok:true});
  assert.equal(await input.inputValue(),'다음 질문','a late reply preserves the next draft');
  await page.getByRole('button',{name:'다시 검색',exact:true}).first().click();
  assert.deepEqual((await sent()).at(-1),{type:'search',text:edit});
  await post({type:'finished',text:edit,ok:false});
  const investigate=page.getByRole('button',{name:'AI 조사'});
  await input.fill('');
  await investigate.click();
  assert.deepEqual((await sent()).at(-1),{type:'investigate',text:edit});
  assert.equal(await investigate.isDisabled(),true);
  await post({type:'finished',text:edit,ok:true});
  await input.fill('새 질문');
  await investigate.click();
  assert.deepEqual((await sent()).at(-1),{type:'investigate',text:'새 질문'});
  await post({type:'finished',text:'새 질문',ok:true});
  await post({type:'focus'});
  assert.equal(await input.evaluate(el=>el===document.activeElement),true);
  await input.fill('다음 질문');
  await page.setViewportSize({width:298,height:120});
  await post({type:'questions',questions:['A'.repeat(80),...items],active:true});
  assert.ok(await page.locator('.history .row').first().evaluate(e=>e.getBoundingClientRect().bottom<=innerHeight),
    'default Explorer height must show a usable history item');
  for (const width of [176,270,420]) {
    await page.setViewportSize({width,height:180});
    await post({type:'questions',questions:['A'.repeat(512),...items],active:true});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.equal(await input.isVisible(),true);
    assert.equal(await page.getByText('A'.repeat(512),{exact:true}).isVisible(),true);
  }
  console.log('Persistent question input, IME, safe text, edit, retry and narrow view passed');
} finally { await browser.close(); }
