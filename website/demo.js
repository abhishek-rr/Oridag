// Browser-only illustrative UI; paths match Oridag's original SVG icons.
const icons = {
  "runs": "M5 6h.5M10 6h9.5M5 12h.5M10 12h9.5M5 18h.5M10 18h6.5",
  "workflows": "M4.5 9h4A1.5 1.5 0 0 0 10 7.5v-3A1.5 1.5 0 0 0 8.5 3h-4A1.5 1.5 0 0 0 3 4.5v3A1.5 1.5 0 0 0 4.5 9ZM15.5 9h4A1.5 1.5 0 0 0 21 7.5v-3A1.5 1.5 0 0 0 19.5 3h-4A1.5 1.5 0 0 0 14 4.5v3A1.5 1.5 0 0 0 15.5 9Z M10 21h4a1.5 1.5 0 0 0 1.5-1.5v-3A1.5 1.5 0 0 0 14 15h-4a1.5 1.5 0 0 0-1.5 1.5v3A1.5 1.5 0 0 0 10 21ZM6.5 9v2a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2V9M12 13v2",
  "inbox": "M4 12l3-6a2 2 0 0 1 1.8-1h6.4A2 2 0 0 1 17 6l3 6v6a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18v-6Zm0 0h4.5l1 2a1.5 1.5 0 0 0 1.3.8h2.4a1.5 1.5 0 0 0 1.3-.8l1-2H20",
  "settings": "M3.5 6h5m4 0h8M3.5 12h10m4 0h3M3.5 18h3m4 0h10M12.5 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm5 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-7 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
  "back": "m14.5 6-6 6 6 6",
  "inspector": "M5 4.5h14A1.5 1.5 0 0 1 20.5 6v12A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18V6A1.5 1.5 0 0 1 5 4.5Zm9 0v15m2.5-11h2m-2 3h2",
  "more": "M5.5 12h.1m6.4 0h.1m6.4 0h.1",
  "play": "M8 5.5a.8.8 0 0 1 1.2-.7l10 6.5a.8.8 0 0 1 0 1.4l-10 6.5a.8.8 0 0 1-1.2-.7V5.5Z",
  "check": "m5.2 12.2 4.1 4.2 9.5-9.2",
  "x": "m6.5 6.5 11 11m0-11-11 11",
  "monitor": "M5 4h14a1.5 1.5 0 0 1 1.5 1.5v11a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5v-11A1.5 1.5 0 0 1 5 4Zm7 14v3m-4 0h8",
  "sun": "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 3v2m0 14v2m-9-9h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m0-12.8L17 7M7 17l-1.4 1.4",
  "moon": "M20 14.6A8.2 8.2 0 0 1 9.4 4a8.3 8.3 0 1 0 10.6 10.6Z",
  "file": "M7 3.5h7l4.5 4.5v11A1.5 1.5 0 0 1 17 20.5H7A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5ZM14 3.5V8h4.5M9 13h6m-6 3h4"
};
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
let appearance = 'system';
function syncThemeControls() {
  const effective = appearance === 'system' ? (systemTheme.matches ? 'dark' : 'light') : appearance;
  document.querySelectorAll('[data-site-theme]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.siteTheme === effective)));
  document.querySelectorAll('[data-appearance]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.appearance === appearance)));
}
function applyTheme(value) {
  appearance = ['system','light','dark'].includes(value) ? value : 'system';
  if (appearance === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = appearance;
  try { localStorage.setItem('oridag-site-theme', appearance); } catch {}
  syncThemeControls();
}
try { applyTheme(localStorage.getItem('oridag-site-theme') || 'system'); } catch { applyTheme('system'); }
systemTheme.addEventListener('change', syncThemeControls);
document.querySelectorAll('[data-site-theme]').forEach(button => button.addEventListener('click', () => applyTheme(button.dataset.siteTheme)));

const demo = document.querySelector('#workflow-demo');
if (demo) {
  const app = demo.querySelector('#demo-app');
  const run = demo.querySelector('#run-demo'), reset = demo.querySelector('#reset-demo');
  const missing = demo.querySelector('#missing-file'), review = demo.querySelector('#require-review');
  const workflowName = 'Feature pipeline';
  const steps = {
    plan: {name:'Design', harness:'Claude Code', deps:[], prompt:'Design a health endpoint and save the plan to artifacts/design.md.', output:'artifacts/design.md', running:'Writing a focused design…', artifact:'Add /health. Return status and verify with a test.'},
    implement: {name:'Implement', harness:'Codex', deps:['plan'], prompt:'Read the design, implement the endpoint, run tests and save the implementation notes.', output:'artifacts/implementation.md', running:'Implementing the endpoint and running tests…', artifact:'Added /health. The sample tests passed.'},
    docs: {name:'Document', harness:'Claude Code', deps:['plan'], prompt:'Read the design and document how to use the endpoint.', output:'artifacts/docs.md', running:'Documenting the endpoint in parallel…', artifact:'GET /health → 200. Documented usage.'},
    review: {name:'Review', harness:'Kiro', deps:['implement','docs'], prompt:'Compare the implementation and documentation. Save review notes and request a human decision if needed.', output:'artifacts/review.md', running:'Checking both branches and preparing review notes…', artifact:'Implementation and docs agree. Suggest adding a verification command.'}
  };
  const stepIds = Object.keys(steps);
  const dependencyNames = id => steps[id].deps.map(dep => steps[dep].name).join(', ') || 'None';
  const labels = {succeeded:'Succeeded', running:'Running', pending:'Pending', failed:'Failed', skipped:'Skipped', blocked:'Blocked', needs:'Needs you'};
  const icon = name => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+icons[name]+'"/></svg>';
  const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const statusPill = (state,id='') => '<span '+(id?'id="'+id+'" ':'')+'class="run-status" data-status="'+state+'"><span class="status-dot"></span><span class="status-text">'+labels[state]+'</span></span>';
  const nav = (name, text) => '<button class="side-item" data-view="'+name+'" aria-pressed="'+String(view===name || view===name+'-list')+'">'+icon(name)+'<span>'+text+'</span>'+(name==='inbox' && states.review==='blocked'?'<b class="demo-badge">1</b>':'')+'</button>';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const data = () => Object.fromEntries(stepIds.map(id => [id,'succeeded']));
  let states = data(), view = 'runs', selected = 'plan', tab = 'transcript', generation = 0, decision = '', feedback = '', editingFeedback = false, attempts = 1, workflowStep = null, running = false, inspectorOpen = true;
  const overall = () => running?'running':Object.values(states).includes('failed')?'failed':states.review==='blocked'?'needs':Object.values(states).every(s=>s==='succeeded')?'succeeded':'pending';
  const hasArtifact = id => states[id]==='succeeded' || id==='review' && (states.review==='blocked' || states.review==='running' && decision!=='');
  const setBusy = busy => {running=busy; run.disabled=busy || states.review==='blocked'; missing.disabled=review.disabled=run.disabled;};
  function node(id, editor=false) {
    const step = steps[id], active = editor ? workflowStep===id : selected===id;
    return '<button class="node'+(!editor?' s-'+states[id]:'')+'" data-'+(editor?'workflow-step':'step')+'="'+id+'" aria-pressed="'+active+'"><span class="node-name">'+(!editor?'<span class="node-dot"></span>':'')+step.name+'</span>'+(editor?'<span class="node-prompt">'+step.prompt+'</span><span class="node-meta">'+step.harness+'</span>':'<span class="node-meta"><span>'+step.harness+'</span><span class="status-text">'+labels[states[id]]+'</span></span>')+'</button>';
  }
  function connector(join=false) {
    const horizontal = '<svg class="edge-horizontal" viewBox="0 0 100 188" preserveAspectRatio="none" aria-hidden="true"><path d="M0 94 H42 Q50 94 50 86 V49 Q50 41 58 41 H100 M0 94 H42 Q50 94 50 102 V139 Q50 147 58 147 H100"/></svg>';
    const vertical = '<svg class="edge-vertical" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="M50 0 V42 Q50 50 42 50 H26 Q24 50 24 58 V100 M50 0 V42 Q50 50 58 50 H74 Q76 50 76 58 V100"/></svg>';
    return '<div class="connector'+(join?' join':'')+'">'+horizontal+vertical+'</div>';
  }
  function graph(editor=false) {
    return '<div class="graph" '+(!editor?'data-clear-step="true"':'data-clear-workflow="true"')+'>'+(!editor && states.review==='blocked'?'<div class="graph-notice">'+requestCard()+'</div>':'')+'<div class="graph-nodes">'+node('plan',editor)+connector()+'<div class="parallel-nodes">'+node('implement',editor)+node('docs',editor)+'</div>'+connector(true)+node('review',editor)+'</div></div>';
  }
  function requestCard() {
    if (states.review!=='blocked') return '<div class="demo-card empty-demo"><strong>Nothing needs you</strong><p>Requests from your workflows will appear here.</p></div>';
    return '<div class="demo-card approval-card"><div class="request-meta">Approval · Review</div><strong>Approve the review notes?</strong><button class="artifact-link" data-action="artifact">'+icon('file')+' artifacts/review.md</button>'+(editingFeedback?'<form class="feedback-form"><label for="demo-feedback">What should change?</label><input id="demo-feedback" required placeholder="Add a verification command" value="'+escape(feedback)+'"><div class="request-actions"><button type="button" class="small" data-action="back-feedback">Back</button><button class="primary" type="submit">Submit</button></div></form>':'<div class="request-actions"><button class="small" data-action="request-changes">Request changes</button><button class="primary" data-action="approve">Approve</button></div>')+'</div>';
  }
  function tabs(names) {
    return '<div class="tabs" role="group" aria-label="Inspector view">'+names.map(name=>'<button data-tab="'+name+'" aria-pressed="'+String(tab===name)+'">'+name[0].toUpperCase()+name.slice(1)+'</button>').join('')+'</div>';
  }
  function taskContent() {
    return '<h3>'+workflowName+'</h3><p>Shared task notes</p>'+stepIds.filter(hasArtifact).map(id=>'<h4>'+steps[id].name+'</h4><p>'+steps[id].artifact+'</p>').join('')+(decision?'<h4>Decision</h4><p>'+escape(decision)+(feedback?' · '+escape(feedback):'')+'</p>':'')+(Object.values(states).includes('failed')?'<p>Review did not start because an implementation output was missing.</p>':'');
  }
  function artifactContent() {
    const available = stepIds.filter(hasArtifact);
    return available.length?available.map(id=>'<h4>'+steps[id].output+'</h4><pre>'+steps[id].artifact+'</pre>').join(''):'<p>No published files in this run.</p>';
  }
  function runInspector() {
    const current=selected?states[selected]:overall();
    const names=selected?['transcript','overview','task']:['task','overview','artifacts'];
    if (!names.includes(tab)) tab=names[0];
    let body;
    if (tab==='task') body=taskContent();
    else if (tab==='artifacts') body=artifactContent();
    else if (tab==='overview') body=selected?'<dl><dt>Status</dt><dd>'+statusPill(current)+'</dd><dt>Harness</dt><dd>'+steps[selected].harness+'</dd><dt>Depends on</dt><dd>'+dependencyNames(selected)+'</dd></dl>'+(current==='failed'?'<div class="demo-error">Required file was not produced · missing_output</div>':current==='skipped'?'<p>Skipped: dependency failed.</p>':'')+'<h4>Outputs</h4><code>'+steps[selected].output+(current==='failed'?' (missing)':'')+'</code><h4>Prompt</h4><p>'+steps[selected].prompt+'</p>':'<dl><dt>Status</dt><dd>'+statusPill(overall())+'</dd><dt>Trigger</dt><dd>Manual</dd></dl><h4>Steps</h4>'+Object.keys(steps).map(id=>'<button class="overview-step" data-step="'+id+'">'+steps[id].name+statusPill(states[id])+'</button>').join('')+(decision?'<h4>Decision history</h4><p>'+escape(decision)+'</p>':'');
    else {
      const messages={pending:'This step will start when its dependencies succeed.',running:steps[selected].running,failed:'Required output '+steps[selected].output+' was not produced.',skipped:'Skipped because a dependency failed.',blocked:'Review notes saved. Waiting for your approval.',succeeded:'Saved '+steps[selected].output+'. '+steps[selected].artifact};
      body='<p class="transcript-meta">Agent transcript · attempt '+(selected==='review'?attempts:1)+'</p><div class="transcript-message">'+messages[current]+'</div>'+(current==='succeeded'?'<div class="transcript-meta">'+icon('check')+' Step succeeded</div>':'')+(selected==='review' && decision?'<p>'+escape(decision)+'</p>':'');
    }
    return '<aside class="demo-inspector" aria-label="Run inspector">'+(selected?'<div class="inspect-head"><button class="icon-button" aria-label="Back to run details" data-action="run-overview">'+icon('back')+'</button><div><strong id="inspect-title">'+steps[selected].name+'</strong><small>'+steps[selected].harness+' · '+(selected==='review'?attempts:1)+' attempt'+(selected==='review'&&attempts>1?'s':'')+'</small></div></div>':'<div class="inspect-head"><strong id="inspect-title">Run details</strong></div>')+tabs(names)+'<div id="inspector-content" class="inspector-content" aria-live="polite">'+body+'</div></aside>';
  }
  function runPage() {
    return '<div class="demo-toolbar"><div class="run-heading"><strong><button class="icon-button" data-action="all-runs" aria-label="All runs">'+icon('back')+'</button><button class="title-link" data-action="open-workflow" title="Open workflow">'+workflowName+'</button></strong>'+statusPill(overall(),'overall-status')+'</div><button class="icon-button" data-action="toggle-inspector" aria-label="Toggle run inspector" aria-expanded="'+inspectorOpen+'">'+icon('inspector')+'</button></div><div class="demo-body'+(inspectorOpen?'':' inspector-closed')+'">'+graph()+(inspectorOpen?runInspector():'')+'</div>';
  }
  function runList() {
    return '<div class="demo-page"><h3>Runs</h3><div class="demo-card list-demo"><button class="overview-step" data-action="open-run"><span><strong>'+workflowName+'</strong><small>4 steps · Manual</small></span>'+statusPill(overall())+'</button></div></div>';
  }
  function workflowList() {
    return '<div class="demo-page"><h3>Workflows</h3><div class="demo-card list-demo"><button class="overview-step" data-action="open-workflow"><span><strong>'+workflowName+'</strong><small>4 steps · 3 harnesses</small></span><span class="workflow-back">Edit ›</span></button></div></div>';
  }
  function workflowPage() {
    const step=workflowStep?steps[workflowStep]:null;
    const panel=step?'<button class="workflow-back" data-action="workflow-overview">'+icon('back')+' Workflow</button><h3>'+step.name+'</h3><div class="demo-field"><label>Prompt</label><div>'+step.prompt+'</div></div><h4>Runs after</h4><p>'+(step.deps.length?dependencyNames(workflowStep):'Starts as soon as the run starts.')+'</p><h4>Files · Produces</h4><code>'+step.output+'</code>'+(step.deps.length?'<h4>Consumes</h4><p>'+step.deps.map(id=>'<code>'+steps[id].output+'</code>').join('<br>')+'</p>':'')+'<details><summary>Agent and limits</summary><p>'+step.harness+(step.harness==='Claude Code'?' · inherited from workflow':' · step override')+'</p></details>':'<h3>Workflow</h3><div class="demo-field"><label>Name</label><div>'+workflowName+'</div></div><details open><summary>Step defaults</summary><dl><dt>Harness</dt><dd>Claude Code</dd><dt>Tool trust</dt><dd>Trusted</dd></dl></details><details><summary>Variables</summary><p>No variables</p></details><details><summary>Schedules</summary><p>No schedules</p></details>';
    return '<div class="demo-toolbar"><div><small>Workflows · revision 1</small><strong>'+workflowName+'</strong></div><button class="small" data-action="run-workflow" '+(running||states.review==='blocked'?'disabled':'')+'>'+icon('play')+' Run</button></div><div class="demo-body">'+graph(true)+'<aside class="demo-inspector workflow-panel" aria-label="Workflow inspector">'+panel+'</aside></div>';
  }
  function settingsPage() {
    return '<div class="demo-page"><h3>Settings</h3><h4>Appearance</h4><div class="demo-card"><strong>Color theme</strong><p>Use your system appearance or choose a theme.</p><div class="demo-seg" role="group" aria-label="Preview color theme">'+[['system','monitor'],['light','sun'],['dark','moon']].map(([value,symbol])=>'<button data-appearance="'+value+'" aria-pressed="'+(appearance===value)+'">'+icon(symbol)+value[0].toUpperCase()+value.slice(1)+'</button>').join('')+'</div></div><h4>Harnesses</h4><div class="demo-card"><strong>Claude Code · Codex · Kiro</strong><p>Existing sign-ins · sample configuration</p></div><p class="transcript-meta">Only appearance changes in this simulation.</p></div>';
  }
  function render() {
    app.innerHTML='<aside class="demo-side" aria-label="Oridag preview navigation"><div class="demo-brand"><img src="./assets/oridag.svg" alt="">Oridag</div>'+nav('runs','Runs')+nav('workflows','Workflows')+nav('inbox','Inbox')+'<div class="demo-side-foot">'+nav('settings','Settings')+'<div class="daemon-status"><span class="daemon-dot"></span><span>Daemon running</span></div></div></aside><div class="demo-main">'+(view==='runs'?runPage():view==='runs-list'?runList():view==='workflows'?workflowPage():view==='workflows-list'?workflowList():view==='settings'?settingsPage():'<div class="demo-page"><h3>Inbox</h3><p>Approvals, questions and scheduled checks</p>'+requestCard()+'</div>')+'</div>';
    setBusy(running);
  }
  async function start() {
    if (running||states.review==='blocked') return;
    const current=++generation, failure=missing.checked, needsReview=review.checked;
    decision=feedback=''; editingFeedback=false; attempts=1; view='runs'; selected='plan'; tab='transcript'; inspectorOpen=true; states={plan:'running',implement:'pending',docs:'pending',review:'pending'}; setBusy(true);render();
    await delay(650); if(current!==generation)return;
    states.plan='succeeded'; states.implement=states.docs='running'; selected='implement'; render();
    await delay(650); if(current!==generation)return;
    states.docs='succeeded'; render();
    await delay(550); if(current!==generation)return;
    states.implement=failure?'failed':'succeeded';
    states.review=failure?'skipped':'running';
    if(!failure) selected='review'; render();
    if(!failure){await delay(650);if(current!==generation)return;states.review=needsReview?'blocked':'succeeded';}
    setBusy(false);render();
  }
  async function resolveApproval(approved) {
    if(states.review!=='blocked')return;
    const current=++generation;
    decision=approved?'Approved':'Changes requested';editingFeedback=false;states.review='running';attempts++;view='runs';selected='review';tab='transcript';inspectorOpen=true;setBusy(true);render();
    await delay(650);if(current!==generation)return;
    states.review=approved?'succeeded':'blocked';setBusy(false);render();
  }
  app.addEventListener('click',event=>{
    const button=event.target.closest('button');
    if(!button){if(event.target.closest('[data-clear-step]')&&!event.target.closest('.graph-notice')){selected=null;tab='task';render();}else if(event.target.closest('[data-clear-workflow]')){workflowStep=null;render();}return;}
    if(button.dataset.view){view=['runs','workflows'].includes(button.dataset.view)?button.dataset.view+'-list':button.dataset.view;editingFeedback=false;render();}
    else if(button.dataset.step){selected=button.dataset.step;tab='transcript';view='runs';inspectorOpen=true;render();}
    else if(button.dataset.workflowStep){workflowStep=button.dataset.workflowStep;render();}
    else if(button.dataset.tab){tab=button.dataset.tab;render();}
    else if(button.dataset.appearance)applyTheme(button.dataset.appearance);
    else switch(button.dataset.action){
      case 'all-runs':view='runs-list';render();break;
      case 'open-run':view='runs';inspectorOpen=true;render();break;
      case 'open-workflow':view='workflows';workflowStep=null;render();break;
      case 'toggle-inspector':inspectorOpen=!inspectorOpen;render();break;
      case 'run-overview':selected=null;tab='task';inspectorOpen=true;render();break;
      case 'workflow-overview':workflowStep=null;render();break;
      case 'run-workflow':void start();break;
      case 'artifact':view='runs';selected=null;tab='artifacts';inspectorOpen=true;render();break;
      case 'approve':void resolveApproval(true);break;
      case 'request-changes':editingFeedback=true;feedback='';render();app.querySelector('#demo-feedback')?.focus();break;
      case 'back-feedback':editingFeedback=false;render();break;
    }
  });
  app.addEventListener('submit',event=>{
    if(!event.target.matches('.feedback-form'))return;
    event.preventDefault();feedback=app.querySelector('#demo-feedback').value.trim();if(feedback)void resolveApproval(false);
  });
  run.addEventListener('click',start);
  reset.addEventListener('click',()=>{generation++;states=data();view='runs';selected='plan';tab='transcript';decision=feedback='';editingFeedback=false;attempts=1;workflowStep=null;inspectorOpen=true;missing.checked=false;review.checked=true;setBusy(false);render();});
  render();
}
