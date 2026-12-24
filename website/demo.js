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
  const steps = {
    plan: {name:'Draft checklist', prompt:'Write a short documentation checklist to artifacts/checklist.md.', output:'artifacts/checklist.md'},
    review: {name:'Review checklist', prompt:'Read the checklist, write review notes, and ask me to approve them before you finish.', output:'artifacts/review.md'}
  };
  const labels = {succeeded:'Succeeded', running:'Running', pending:'Pending', failed:'Failed', skipped:'Skipped', blocked:'Blocked', needs:'Needs you'};
  const icon = name => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+icons[name]+'"/></svg>';
  const escape = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const statusPill = (state,id='') => '<span '+(id?'id="'+id+'" ':'')+'class="run-status" data-status="'+state+'"><span class="status-dot"></span><span class="status-text">'+labels[state]+'</span></span>';
  const nav = (name, text) => '<button class="side-item" data-view="'+name+'" aria-pressed="'+String(view===name || view===name+'-list')+'">'+icon(name)+'<span>'+text+'</span>'+(name==='inbox' && states.review==='blocked'?'<b class="demo-badge">1</b>':'')+'</button>';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const data = () => ({plan:'succeeded',review:'succeeded'});
  let states = data(), view = 'runs', selected = 'plan', tab = 'transcript', generation = 0, decision = '', feedback = '', editingFeedback = false, attempts = 1, workflowStep = null, running = false, inspectorOpen = true;
  const overall = () => states.plan==='failed'?'failed':states.review==='blocked'?'needs':Object.values(states).every(s=>s==='succeeded')?'succeeded':running?'running':'pending';
  const hasPlan = () => states.plan==='succeeded';
  const hasReview = () => ['blocked','succeeded'].includes(states.review) || (states.review==='running' && decision!=='');
  const setBusy = busy => {running=busy; run.disabled=busy || states.review==='blocked'; missing.disabled=review.disabled=run.disabled;};
  function node(id, editor=false) {
    const step = steps[id], active = editor ? workflowStep===id : selected===id;
    return '<button class="node'+(!editor?' s-'+states[id]:'')+'" data-'+(editor?'workflow-step':'step')+'="'+id+'" aria-pressed="'+active+'"><span class="node-name">'+(!editor?'<span class="node-dot"></span>':'')+step.name+'</span>'+(editor?'<span class="node-prompt">'+step.prompt+'</span><span class="node-meta">Claude Code</span>':'<span class="node-meta"><span>Claude Code</span> · <span class="status-text">'+labels[states[id]]+'</span></span>')+'</button>';
  }
  function graph(editor=false) {
    return '<div class="graph" '+(!editor?'data-clear-step="true"':'data-clear-workflow="true"')+'>'+(!editor && states.review==='blocked'?'<div class="graph-notice">'+requestCard()+'</div>':'')+'<div class="graph-nodes">'+node('plan',editor)+'<div class="connector" aria-hidden="true"></div>'+node('review',editor)+'</div></div>';
  }
  function requestCard() {
    if (states.review!=='blocked') return '<div class="demo-card empty-demo"><strong>Nothing needs you</strong><p>Requests from your workflows will appear here.</p></div>';
    return '<div class="demo-card approval-card"><div class="request-meta">Approval · Review checklist</div><strong>Approve the review notes?</strong><button class="artifact-link" data-action="artifact">'+icon('file')+' artifacts/review.md</button>'+(editingFeedback?'<form class="feedback-form"><label for="demo-feedback">What should change?</label><input id="demo-feedback" required placeholder="Add a verification command" value="'+escape(feedback)+'"><div class="request-actions"><button type="button" class="small" data-action="back-feedback">Back</button><button class="primary" type="submit">Submit</button></div></form>':'<div class="request-actions"><button class="small" data-action="request-changes">Request changes</button><button class="primary" data-action="approve">Approve</button></div>')+'</div>';
  }
  function tabs(names) {
    return '<div class="tabs" role="group" aria-label="Inspector view">'+names.map(name=>'<button data-tab="'+name+'" aria-pressed="'+String(tab===name)+'">'+name[0].toUpperCase()+name.slice(1)+'</button>').join('')+'</div>';
  }
  function taskContent() {
    return '<h3>Documentation checklist</h3><p>Shared task notes</p>'+(hasPlan()?'<h4>Draft checklist</h4><p>Saved three verification steps to the checklist.</p>':'<p>Waiting for the required checklist file.</p>')+(hasReview()?'<h4>Review checklist</h4><p>Reviewed the checklist. Suggested adding a verification command.</p>':'')+(decision?'<h4>Decision</h4><p>'+escape(decision)+(feedback?' · '+escape(feedback):'')+'</p>':'');
  }
  function artifactContent() {
    return hasPlan()?'<h4>artifacts/checklist.md</h4><pre>- Confirm prerequisites\n- Run quick start\n- Verify expected result</pre>'+(hasReview()?'<h4>artifacts/review.md</h4><pre>Suggestion: add a verification command.</pre>':''):'<p>No published files in this run.</p>';
  }
  function runInspector() {
    const current=selected?states[selected]:overall();
    const names=selected?['transcript','overview','task']:['task','overview','artifacts'];
    if (!names.includes(tab)) tab=names[0];
    let body;
    if (tab==='task') body=taskContent();
    else if (tab==='artifacts') body=artifactContent();
    else if (tab==='overview') body=selected?'<dl><dt>Status</dt><dd>'+statusPill(current)+'</dd><dt>Harness</dt><dd>Claude Code</dd><dt>Depends on</dt><dd>'+(selected==='review'?'plan':'None')+'</dd></dl>'+(current==='failed'?'<div class="demo-error">Required file was not produced · missing_output</div>':current==='skipped'?'<p>Skipped: dependency failed.</p>':'')+'<h4>Outputs</h4><code>'+steps[selected].output+(current==='failed'?' (missing)':'')+'</code><h4>Prompt</h4><p>'+steps[selected].prompt+'</p>':'<dl><dt>Status</dt><dd>'+statusPill(overall())+'</dd><dt>Trigger</dt><dd>Manual</dd></dl><h4>Steps</h4>'+Object.keys(steps).map(id=>'<button class="overview-step" data-step="'+id+'">'+steps[id].name+statusPill(states[id])+'</button>').join('')+(decision?'<h4>Decision history</h4><p>'+escape(decision)+'</p>':'');
    else {
      const messages={pending:'This step will start when its dependencies succeed.',running:selected==='plan'?'Writing the documentation checklist…':'Reviewing artifacts/checklist.md…',failed:'Required output artifacts/checklist.md was not produced.',skipped:'Skipped because the draft step failed.',blocked:'Review notes saved. Waiting for your approval.',succeeded:selected==='plan'?'Created artifacts/checklist.md. Required output verified.':'Read artifacts/checklist.md. Saved artifacts/review.md.'};
      body='<p class="transcript-meta">Agent transcript · attempt '+(selected==='review'?attempts:1)+'</p><div class="transcript-message">'+messages[current]+'</div>'+(current==='succeeded'?'<div class="transcript-meta">'+icon('check')+' Step succeeded</div>':'')+(selected==='review' && decision?'<p>'+escape(decision)+'</p>':'');
    }
    return '<aside class="demo-inspector" aria-label="Run inspector">'+(selected?'<div class="inspect-head"><button class="icon-button" aria-label="Back to run details" data-action="run-overview">'+icon('back')+'</button><div><strong id="inspect-title">'+steps[selected].name+'</strong><small>Claude Code · '+(selected==='review'?attempts:1)+' attempt'+(selected==='review'&&attempts>1?'s':'')+'</small></div></div>':'<div class="inspect-head"><strong id="inspect-title">Run details</strong></div>')+tabs(names)+'<div id="inspector-content" class="inspector-content" aria-live="polite">'+body+'</div></aside>';
  }
  function runPage() {
    return '<div class="demo-toolbar"><div class="run-heading"><strong><button class="icon-button" data-action="all-runs" aria-label="All runs">'+icon('back')+'</button><button class="title-link" data-action="open-workflow" title="Open workflow">Checklist review</button></strong>'+statusPill(overall(),'overall-status')+'</div><button class="icon-button" data-action="toggle-inspector" aria-label="Toggle run inspector" aria-expanded="'+inspectorOpen+'">'+icon('inspector')+'</button></div><div class="demo-body'+(inspectorOpen?'':' inspector-closed')+'">'+graph()+(inspectorOpen?runInspector():'')+'</div>';
  }
  function runList() {
    return '<div class="demo-page"><h3>Runs</h3><div class="demo-card list-demo"><button class="overview-step" data-action="open-run"><span><strong>Checklist review</strong><small>2 steps · Manual</small></span>'+statusPill(overall())+'</button></div></div>';
  }
  function workflowList() {
    return '<div class="demo-page"><h3>Workflows</h3><div class="demo-card list-demo"><button class="overview-step" data-action="open-workflow"><span><strong>Checklist review</strong><small>2 steps · Claude Code</small></span><span class="workflow-back">Edit ›</span></button></div></div>';
  }
  function workflowPage() {
    const step=workflowStep?steps[workflowStep]:null;
    const panel=step?'<button class="workflow-back" data-action="workflow-overview">'+icon('back')+' Workflow</button><h3>'+step.name+'</h3><div class="demo-field"><label>Prompt</label><div>'+step.prompt+'</div></div><h4>Runs after</h4><p>'+(workflowStep==='review'?'Draft checklist':'Starts as soon as the run starts.')+'</p><h4>Files · Produces</h4><code>'+step.output+'</code><details><summary>Agent and limits</summary><p>Claude Code · inherited from workflow</p></details>':'<h3>Workflow</h3><div class="demo-field"><label>Name</label><div>Checklist review</div></div><details open><summary>Step defaults</summary><dl><dt>Harness</dt><dd>Claude Code</dd><dt>Trust</dt><dd>Ask</dd></dl></details><details><summary>Variables</summary><p>No variables</p></details><details><summary>Schedules</summary><p>No schedules</p></details>';
    return '<div class="demo-toolbar"><div><small>Workflows · revision 1</small><strong>Checklist review</strong></div><button class="small" data-action="run-workflow" '+(running||states.review==='blocked'?'disabled':'')+'>'+icon('play')+' Run</button></div><div class="demo-body">'+graph(true)+'<aside class="demo-inspector workflow-panel" aria-label="Workflow inspector">'+panel+'</aside></div>';
  }
  function settingsPage() {
    return '<div class="demo-page"><h3>Settings</h3><h4>Appearance</h4><div class="demo-card"><strong>Color theme</strong><p>Use your system appearance or choose a theme.</p><div class="demo-seg" role="group" aria-label="Preview color theme">'+[['system','monitor'],['light','sun'],['dark','moon']].map(([value,symbol])=>'<button data-appearance="'+value+'" aria-pressed="'+(appearance===value)+'">'+icon(symbol)+value[0].toUpperCase()+value.slice(1)+'</button>').join('')+'</div></div><h4>Harnesses</h4><div class="demo-card"><strong>Claude Code</strong><p>Existing sign-in · sample configuration</p></div><p class="transcript-meta">Only appearance changes in this simulation.</p></div>';
  }
  function render() {
    app.innerHTML='<aside class="demo-side" aria-label="Oridag preview navigation"><div class="demo-brand"><img src="./assets/oridag.svg" alt="">Oridag</div>'+nav('runs','Runs')+nav('workflows','Workflows')+nav('inbox','Inbox')+'<div class="demo-side-foot">'+nav('settings','Settings')+'<div class="daemon-status"><span class="daemon-dot"></span><span>Daemon running</span></div></div></aside><div class="demo-main">'+(view==='runs'?runPage():view==='runs-list'?runList():view==='workflows'?workflowPage():view==='workflows-list'?workflowList():view==='settings'?settingsPage():'<div class="demo-page"><h3>Inbox</h3><p>Approvals, questions and scheduled checks</p>'+requestCard()+'</div>')+'</div>';
    setBusy(running);
  }
  async function start() {
    if (running||states.review==='blocked') return;
    const current=++generation, failure=missing.checked, needsReview=review.checked;
    decision=feedback=''; editingFeedback=false; attempts=1; view='runs'; selected='plan'; tab='transcript'; inspectorOpen=true; states={plan:'running',review:'pending'}; setBusy(true);render();
    await delay(650); if(current!==generation)return;
    states.plan=failure?'failed':'succeeded';states.review=failure?'skipped':'running';if(!failure)selected='review';render();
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
