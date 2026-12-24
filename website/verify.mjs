import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve, extname } from 'node:path';
import { chromium } from 'playwright';
import { pages } from './content.mjs';

const root = fileURLToPath(new URL('./dist/', import.meta.url));
const mime = {'.html':'text/html; charset=utf-8','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.png':'image/png','.xml':'application/xml','.yaml':'text/plain'};
const server = createServer(async (request, response) => {
  try {
    const path = new URL(request.url,'http://localhost').pathname;
    if (!path.startsWith('/Oridag/')) { response.writeHead(404).end(); return; }
    let file = resolve(root, decodeURIComponent(path.slice('/Oridag/'.length)));
    if (!file.startsWith(resolve(root) + '/') && file !== resolve(root)) { response.writeHead(403).end(); return; }
    if ((await stat(file)).isDirectory()) file = join(file,'index.html');
    response.writeHead(200, {'Content-Type':mime[extname(file)] || 'text/plain'}).end(await readFile(file));
  } catch { response.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const url = 'http://127.0.0.1:' + server.address().port + '/Oridag/';
let browser;
try {
  browser = await chromium.launch({headless:true, ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {})});
  const page = await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light'});
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('response', response => { if (response.status() >= 400 && response.url().startsWith(url)) errors.push(response.url() + ' ' + response.status()); });
  for (const entry of pages) {
    assert.equal((await page.goto(url + entry.path)).status(),200);
    assert.equal(await page.locator('h1').count(),1);
    assert.ok(await page.locator('meta[name="description"]').getAttribute('content'));
    const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    assert.equal(canonical, new URL(entry.path, 'https://oridag.com/').href);
    const internal = await page.locator('a[href]').evaluateAll(links => links.map(a=>a.href).filter(h=>h.startsWith(location.origin)));
    for (const link of new Set(internal)) assert.ok((await page.request.get(link.split('#')[0])).ok(), link);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,entry.path+' overflow');
  }
  await page.goto(url);
  const lightTheme = page.getByRole('button',{name:'Light theme',exact:true});
  const darkTheme = page.getByRole('button',{name:'Dark theme',exact:true});
  assert.equal(await page.locator('html').getAttribute('data-theme'),null,'System is the initial default');
  assert.equal(await lightTheme.getAttribute('aria-pressed'),'true');
  await page.emulateMedia({colorScheme:'dark'});
  await page.waitForFunction(() => document.querySelector('[data-site-theme=dark]').getAttribute('aria-pressed') === 'true');
  assert.equal(await page.locator('html').getAttribute('data-theme'),null);
  await lightTheme.click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await darkTheme.click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  await page.goto(url+'docs/');
  assert.equal(await darkTheme.getAttribute('aria-pressed'),'true');
  await page.goto(url);
  assert.equal(await page.locator('nav a').last().textContent(),'GitHub ↗');
  assert.match(await page.locator('footer').getByRole('link',{name:'Feedback',exact:true}).getAttribute('href'),/\/Oridag\/issues$/i);
  const demo = page.locator('#workflow-demo');
  const status = () => demo.locator('#overall-status .status-text').textContent();
  const scenario = async state => page.waitForFunction(state => document.querySelector('#overall-status')?.dataset.status === state, state);
  assert.equal(await status(),'Succeeded');
  assert.equal(await demo.locator('.graph-nodes [data-step]').count(),4);
  assert.equal(await page.locator('.hero .eyebrow').textContent(),'Open source · Self-hosted');
  assert.match(await page.locator('.hero p').textContent(),/cloud desktop, or server/);
  assert.equal(await page.locator('script[type="application/ld+json"]').evaluate(el=>JSON.parse(el.textContent)['@graph'].find(o=>o['@type']==='WebSite').name),'Oridag');
  await demo.getByRole('button',{name:'All runs'}).click();
  assert.match(await demo.locator('.list-demo').innerText(),/Feature pipeline/);
  await demo.locator('[data-action=open-run]').click();
  await demo.getByRole('button',{name:'Toggle run inspector'}).click();
  assert.equal(await demo.locator('.demo-inspector').count(),0);
  await demo.getByRole('button',{name:'Toggle run inspector'}).click();
  await demo.locator('[data-step=review]').click();
  assert.equal(await demo.locator('#inspect-title').textContent(),'Review');
  assert.equal(await demo.locator('[data-tab=artifacts]').count(),0,'Artifacts belong in the run inspector');
  await demo.getByRole('button',{name:'Back to run details'}).click();
  await demo.locator('[data-tab=artifacts]').click();
  assert.match(await demo.locator('#inspector-content').innerText(),/review.md/);
  assert.match(await demo.locator('#inspector-content').innerText(),/implementation.md/);
  assert.match(await demo.locator('#inspector-content').innerText(),/docs.md/);
  await demo.locator('[data-view=workflows]').click();
  await demo.locator('[data-action=open-workflow]').click();
  assert.match(await demo.locator('.workflow-panel').innerText(),/Step defaults/);
  await demo.locator('[data-workflow-step=review]').click();
  assert.match(await demo.locator('.workflow-panel').innerText(),/Implement, Document/);
  assert.match(await demo.locator('.workflow-panel').innerText(),/artifacts\/implementation.md/);
  assert.match(await demo.locator('.workflow-panel').innerText(),/artifacts\/docs.md/);
  await demo.locator('[data-action=workflow-overview]').click();
  assert.match(await demo.locator('.workflow-panel').innerText(),/Step defaults/);
  await demo.locator('#run-demo').click();
  await page.waitForFunction(()=>document.querySelector('[data-step=implement]')?.classList.contains('s-running') && document.querySelector('[data-step=docs]')?.classList.contains('s-running'));
  assert.equal(await demo.locator('[data-step=review] .status-text').textContent(),'Pending');
  await page.waitForFunction(()=>document.querySelector('[data-step=docs]')?.classList.contains('s-succeeded') && document.querySelector('[data-step=implement]')?.classList.contains('s-running'));
  assert.equal(await demo.locator('[data-step=review] .status-text').textContent(),'Pending','Fan-in must wait for both branches');
  await scenario('needs');
  assert.equal(await demo.locator('[data-step=review] .status-text').textContent(),'Blocked');
  await demo.locator('[data-view=inbox]').click();
  assert.match(await demo.locator('.approval-card').innerText(),/Approve the review notes/);
  await demo.getByRole('button',{name:'Request changes',exact:true}).click();
  await demo.locator('#demo-feedback').fill('Add a verification command');
  await demo.getByRole('button',{name:'Submit',exact:true}).click();
  await scenario('needs');
  await demo.getByRole('button',{name:'Approve',exact:true}).click();
  await scenario('succeeded');
  assert.match(await demo.locator('#inspector-content').innerText(),/Approved/);
  await demo.locator('[data-action=run-overview]').first().click();
  await demo.locator('[data-tab=task]').click();
  assert.match(await demo.locator('#inspector-content').innerText(),/Add a verification command/);
  await demo.locator('#require-review').uncheck();
  await demo.locator('#run-demo').click();
  await scenario('succeeded');
  await demo.locator('#missing-file').check();
  await demo.locator('#run-demo').click();
  await scenario('failed');
  assert.equal(await demo.locator('[data-step=review] .status-text').textContent(),'Skipped');
  assert.equal(await demo.locator('[data-step=implement] .status-text').textContent(),'Failed');
  assert.equal(await demo.locator('[data-step=docs] .status-text').textContent(),'Succeeded');
  await demo.locator('[data-tab=overview]').click();
  assert.match(await demo.locator('#inspector-content').innerText(),/missing_output/);
  await demo.getByRole('button',{name:'Back to run details'}).click();
  await demo.locator('[data-tab=artifacts]').click();
  assert.match(await demo.locator('#inspector-content').innerText(),/docs.md/);
  assert.doesNotMatch(await demo.locator('#inspector-content').innerText(),/review.md|implementation.md/);
  await demo.locator('#reset-demo').click();
  assert.equal(await status(),'Succeeded');
  assert.equal(await demo.locator('#missing-file').isChecked(),false);
  assert.equal(await demo.locator('#require-review').isChecked(),true);
  await demo.locator('[data-view=settings]').click();
  await demo.getByRole('button',{name:'Dark',exact:true}).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  assert.equal(await darkTheme.getAttribute('aria-pressed'),'true');
  await page.reload();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  if (process.env.SCREENSHOT_DIR) {
    await page.screenshot({path:join(process.env.SCREENSHOT_DIR,'dark.png'),fullPage:false});
    await demo.locator('[data-view=workflows]').click();
  await demo.locator('[data-action=open-workflow]').click();
    await demo.locator('[data-workflow-step=review]').click();
    await demo.screenshot({path:join(process.env.SCREENSHOT_DIR,'workflow.png')});
    await demo.locator('#run-demo').click();
    await scenario('needs');
    await demo.screenshot({path:join(process.env.SCREENSHOT_DIR,'approval.png')});
    await demo.locator('#reset-demo').click();
  }
  await lightTheme.click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await demo.locator('[data-view=settings]').click();
  assert.equal(await demo.getByRole('button',{name:'Light',exact:true}).getAttribute('aria-pressed'),'true');
  await demo.getByRole('button',{name:'System',exact:true}).click();
  assert.equal(await page.locator('html').getAttribute('data-theme'),null);
  assert.equal(await darkTheme.getAttribute('aria-pressed'),'true');
  await lightTheme.click();
  await demo.locator('[data-view=runs]').click();
  await demo.locator('[data-action=open-run]').click();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({path:join(process.env.SCREENSHOT_DIR,'light.png'),fullPage:false});
  await page.setViewportSize({width:850,height:900});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,'Tablet overflow');
  await page.setViewportSize({width:390,height:844});
  for (const entry of pages) {
    await page.goto(url + entry.path);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,'Mobile overflow: '+entry.path);
  }
  await page.goto(url);
  for (const view of ['runs','workflows','inbox','settings']) {
    await demo.locator('[data-view='+view+']').click();
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,'Mobile demo overflow: '+view);
  }
  await demo.locator('[data-view=runs]').click();
  await demo.locator('[data-action=open-run]').click();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({path:join(process.env.SCREENSHOT_DIR,'mobile.png'),fullPage:true});
  assert.deepEqual(errors,[]);
  assert.ok((await page.request.get(url+'sitemap.xml')).ok());
  console.log('PASS: all pages and internal links under /Oridag/, metadata, desktop/mobile overflow, theme persistence, parallel execution and fan-in, step and workflow inspection, Inbox approval and change request, success, missing file, reset, sitemap.');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
