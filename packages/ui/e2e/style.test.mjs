// Real renderer + disposable daemon + fake harness; no user profile or paid agents.
// Run after pnpm build: node --test packages/ui/e2e/style.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startDaemon } from '../../daemon/dist/index.js';
import { startUiServer } from '../../cli/dist/ui-server.js';

function workflow(name, steps) {
  return [
    'apiVersion: oridag.dev/v1alpha1', 'kind: Workflow', 'metadata:', '  name: ' + name,
    'defaults:', '  harness: fake', 'steps:', ...steps
  ].join('\n');
}
const reviewWorkflow = workflow('Documentation review', [
  '  draft:', '    name: Draft checklist', '    prompt: |',
  '      @say Reading the quick start and checking prerequisites.',
  '      @say Draft complete. Saved three verification steps.',
  '      @write artifacts/checklist.md # Installation checklist',
  '      @append ## Draft checklist\\nCheck prerequisites, install, and verify.',
  '    outputs: { checklist: { file: artifacts/checklist.md } }',
  '  review:', '    name: Review checklist', '    dependsOn: [draft]',
  '    inputs: { checklist: { from: draft.checklist } }', '    prompt: |',
  '      @say The checklist is ready for human review.',
  '      @ask Review the documentation checklist before continuing?',
  '      @say Review complete. Add a verification command.',
  '      @write artifacts/review.md # Review notes',
  '  finalize:', '    name: Finalize notes', '    dependsOn: [review]',
  '    prompt: "@say Documentation notes are ready."'
]);
const failureWorkflow = workflow('Check required handoff', [
  '  prepare:', '    name: Draft checklist', '    prompt: "@say No file was written."',
  '    outputs: { checklist: { file: artifacts/checklist.md } }',
  '  review:', '    name: Review checklist', '    dependsOn: [prepare]',
  '    inputs: { checklist: { from: prepare.checklist } }', '    prompt: "@say Review complete."'
]);

test('neutral Run Detail style: real success, intervention and blocked states in both appearances',async()=>{
  const temp=mkdtempSync(join(tmpdir(),'oridag-style-'));
  const oldHome=process.env.ORIDAG_HOME, oldSocket=process.env.ORIDAG_SOCKET, oldFake=process.env.ORIDAG_SHOW_FAKE;
  delete process.env.ORIDAG_SOCKET;
  process.env.ORIDAG_HOME=join(temp,'profile');
  process.env.ORIDAG_SHOW_FAKE='1';
  let daemon,server,browser;
  const screenshots=process.env.ORIDAG_STYLE_SCREENSHOTS;
  try{
    daemon=await startDaemon({dataDir:process.env.ORIDAG_HOME,quiet:true});
    server=await startUiServer({socket:daemon.paths.socket,distDir:new URL('../dist/',import.meta.url).pathname});
    browser=await chromium.launch();
    const page=await browser.newPage({viewport:{width:1440,height:900},colorScheme:'light'});
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    const screenshot=async(name)=>{await page.waitForTimeout(220);if(screenshots){mkdirSync(screenshots,{recursive:true});await page.screenshot({path:join(screenshots,name+'.png')});}};
    await page.goto(server.url);
    const review=daemon.engine.createWorkflow({yaml:reviewWorkflow}).workflow;
    const run=daemon.engine.startRun(review.id,{}).run;
    const runUrl=server.url.split('?')[0]+'#/runs/';
    await page.goto(runUrl+run.id+'/review');
    await page.waitForSelector('.node[data-step=draft].s-succeeded');
    await page.waitForSelector('.node[data-step=review].s-blocked');
    await page.waitForSelector('[data-testid=intervention]');
    await page.waitForSelector('.transcript:has-text("The checklist is ready")');
    await page.waitForTimeout(350);
    for(const mode of ['light','dark']){
      await page.emulateMedia({colorScheme:mode});
      await screenshot('needs-you-'+mode);
      const ratios=await page.evaluate(()=>{
        const s=getComputedStyle(document.documentElement);
        const color=(name)=>s.getPropertyValue(name).trim();
        const luminance=(hex)=>{
          const parts=hex.slice(1).match(/../g).map(x=>parseInt(x,16)/255);
          const v=parts.map(x=>x<=0.04045?x/12.92:((x+0.055)/1.055)**2.4);
          return .2126*v[0]+.7152*v[1]+.0722*v[2];
        };
        const contrast=(a,b)=>{const x=luminance(color(a)),y=luminance(color(b));return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
        return {
          secondary:[...['--bg','--panel','--sunken'].map(bg=>contrast('--text-3',bg))],
          primary:contrast('--on-primary','--primary'),
          status:['green','amber','blue','red'].map(c=>contrast('--'+c,'--'+c+'-soft')),
          edge:contrast('--graph-edge','--bg')
        };
      });
      console.log(mode,JSON.stringify(ratios));
      assert.ok([...ratios.secondary,ratios.primary,...ratios.status].every(x=>x>=4.5),'Text contrast '+mode);
      assert.ok(ratios.edge>=3,'Graph edge contrast '+mode);
      // Settings and the connection indicator share the footer at either sidebar width.
      for (const width of [1440, 980]) {
        await page.setViewportSize({width,height:900});
        const sidebar=page.getByRole('navigation');
        const settings=sidebar.getByRole('link',{name:'Settings',exact:true});
        const inbox=sidebar.getByRole('link',{name:/^Inbox/});
        const daemonStatus=sidebar.getByText('Daemon running',{exact:true});
        const statusRow=sidebar.locator('.daemon-status');
        await daemonStatus.waitFor({state:'attached'});
        const [side,settingsRow,inboxRow,status,icon,dot]=await Promise.all([
          sidebar.boundingBox(), settings.boundingBox(), inbox.boundingBox(), statusRow.boundingBox(),
          settings.locator('svg').boundingBox(), statusRow.locator('.live-dot').boundingBox()
        ]);
        assert.ok(settingsRow.y > inboxRow.y+inboxRow.height+80,'Settings sits apart from the main links');
        assert.ok(status.y >= settingsRow.y+settingsRow.height && status.y-settingsRow.y-settingsRow.height < 12,'Status sits just below Settings');
        assert.ok(side.y+side.height-status.y-status.height < 32,'Status stays near the bottom');
        assert.ok(Math.abs(icon.x+icon.width/2-dot.x-dot.width/2)<1,'Icon and status dot share a center');
        if (width === 1440) {
          const label=await settings.getByText('Settings',{exact:true}).boundingBox();
          const statusLabel=await daemonStatus.boundingBox();
          assert.ok(Math.abs(label.x-statusLabel.x)<1,'Settings and daemon labels align');
        }
        for(const name of ['Runs','Workflows','Inbox','Settings']) {
          assert.equal(await sidebar.getByRole('link',{name:new RegExp('^'+name)}).count(),1,name+' remains accessible');
        }
      }
      await page.setViewportSize({width:1440,height:900});
    }
    await page.getByTestId('intervention').getByRole('button',{name:'Allow'}).click();
    await page.waitForSelector('.run-head .pill:has-text("Succeeded")',{timeout:15000});
    await page.locator('.node[data-step=draft]').click();
    await page.waitForSelector('.transcript:has-text("Draft complete")');
    await page.locator('.toast').waitFor({state:'detached',timeout:6000});
    for(const mode of ['light','dark']){await page.emulateMedia({colorScheme:mode});await screenshot('success-'+mode);}
    // Ensure the overview displays the real output and task remains available.
    await page.getByRole('button',{name:'Overview',exact:true}).click();
    await page.waitForSelector('.kv:has-text("artifacts/checklist.md")');
    await page.getByRole('button',{name:'Task',exact:true}).click();
    await page.waitForSelector('.md:has-text("Check prerequisites")');
    const missing=daemon.engine.createWorkflow({yaml:failureWorkflow}).workflow;
    const failed=daemon.engine.startRun(missing.id,{}).run;
    await page.goto(runUrl+failed.id+'/review');
    await page.waitForSelector('.node[data-step=prepare].s-failed');
    await page.waitForSelector('.node[data-step=review].s-skipped');
    await page.waitForSelector('.empty:has-text("Skipped")');
    await page.waitForTimeout(300);
    for(const mode of ['light','dark']){await page.emulateMedia({colorScheme:mode});await screenshot('blocked-'+mode);}
    await page.getByRole('button',{name:'Overview',exact:true}).click();
    await page.waitForSelector('.kv .pill:has-text("Skipped")');
    assert.equal(await page.locator('.node.s-skipped').evaluate(el=>getComputedStyle(el).opacity),'1');
    // A quiet divider still has pointer and keyboard affordances.
    const divider = page.getByRole('separator', { name: 'Run inspector' });
    await page.mouse.move(205,20);
    assert.equal(await divider.evaluate(el => getComputedStyle(el,'::before').backgroundColor), 'rgba(0, 0, 0, 0)');
    await divider.hover();
    assert.notEqual(await divider.evaluate(el => getComputedStyle(el,'::before').backgroundColor), 'rgba(0, 0, 0, 0)');
    // Forced light and dark persist across reload; system follows OS again.
    await page.getByRole('link',{name:'Settings',exact:true}).click();
    const themes=page.getByRole('group',{name:'Color theme'});
    await themes.getByRole('button',{name:'System'}).waitFor();
    await page.emulateMedia({colorScheme:'dark'});
    await themes.getByRole('button',{name:'Light'}).click();
    await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');
    await page.reload();
    assert.equal(await themes.getByRole('button',{name:'Light'}).getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
    await themes.getByRole('button',{name:'Dark'}).click();
    await page.emulateMedia({colorScheme:'light'});
    await page.reload();
    assert.equal(await themes.getByRole('button',{name:'Dark'}).getAttribute('aria-pressed'),'true');
    assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
    await themes.getByRole('button',{name:'System'}).click();
    await page.waitForFunction(()=>document.documentElement.dataset.theme==='light');
    await page.emulateMedia({colorScheme:'dark'});
    await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
    await screenshot('settings-dark');
    await themes.getByRole('button',{name:'Light'}).click();
    await screenshot('settings-light');
    assert.deepEqual(errors,[]);
  } finally {
    await browser?.close(); await server?.close(); await daemon?.stop();
    rmSync(temp,{recursive:true,force:true});
    for(const [key,value] of [['ORIDAG_HOME',oldHome],['ORIDAG_SOCKET',oldSocket],['ORIDAG_SHOW_FAKE',oldFake]]) {
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
    }
  }
});
