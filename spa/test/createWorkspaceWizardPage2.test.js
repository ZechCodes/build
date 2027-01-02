// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
const mocks=vi.hoisted(()=>({read:vi.fn(),submit:vi.fn(),progress:vi.fn(),call:vi.fn(),consume:vi.fn()}));
vi.mock('../src/app.js',()=>({go:vi.fn()}));
vi.mock('../src/core/inboxDevices.js',()=>({deviceCall:()=>mocks.call,deviceCatalog:async()=>null}));
vi.mock('../src/core/createWorkspaceTargets.js',()=>({readCreateWorkspaceTargets:mocks.read,followCreateWorkspaceTargets:()=>()=>{},submitCreateWorkspace:mocks.submit,taskCountText:()=> '0 tasks',createLegacyWorkspace:vi.fn(),cacheCreatedResources:vi.fn(),createdWorkspaceRoute:vi.fn(),discardCreatedProject:vi.fn(),discardCreatedEnvironment:vi.fn(),consumeCreateWorkspaceAttempt:mocks.consume}));
vi.mock('../src/core/createWorkspaceProgress.js',()=>({openCreateWorkspaceProgress:mocks.progress}));
vi.mock('../src/core/motion.js',()=>({reveal:async el=>{el.hidden=false;},hide:async el=>{el.hidden=true;},settleHidden:()=>{}}));
const {openCreateWorkspaceWizard}=await import('../src/core/createWorkspaceWizard.js');
const {wipeUiRecords,readUiRecord}=await import('../src/core/localUiStore.js');
const {wipeCache}=await import('../src/core/localCache.js');
const {uiAddress}=await import('../src/core/localUiState.js');
let screen;
const snapshot=()=>({devices:[{id:'d1',name:'Laptop'}],projects:[],environments:[],workspaces:[],support:{d1:true},features:{d1:{create:true,createProject:true,addedSources:true}}});
const query=s=>document.querySelector(s);
const click=s=>query(s).click();
const input=(s,value)=>{query(s).value=value;query(s).dispatchEvent(new Event('input'));};
const open=async(options={})=>{screen=openCreateWorkspaceWizard(options);await screen.ready;};
beforeEach(async()=>{
 globalThis.indexedDB=new IDBFactory();globalThis.IDBKeyRange=IDBKeyRange;await wipeUiRecords();await wipeCache();document.body.innerHTML='';vi.clearAllMocks();
 mocks.read.mockResolvedValue(snapshot());mocks.call.mockResolvedValue({path:'/code',parent:'/',entries:[{path:'/code/api',name:'api',is_git:true}]});
 mocks.progress.mockReturnValue({ready:Promise.resolve(),close:vi.fn()});mocks.submit.mockReturnValue({operationId:'one',ready:Promise.resolve(),completion:Promise.resolve(),get:async()=>({})});
});
afterEach(async()=>{await screen?.close();screen=null;});

it('chooses a folder in a separate dialog and restores the wizard draft and focus', async () => {
 await open({ newEnvironment: true, deviceId: 'd1' });
 click('[data-folder-add="remote"]');
 input('[data-folder-value]', 'https://github.com/org/api.git');
 click('[data-folder-add="path"]');
 const folderSheet = '.modal-scrim > .wizard-folder-browser[role="dialog"]';
 const layer = query(folderSheet);
 expect(layer).not.toBeNull();
 expect(layer.closest('.create-workspace-sheet')).toBeNull();
 expect(layer.querySelector('h2').textContent).toBe('Choose folder');
 await vi.waitFor(() => expect(layer.querySelector('.use')).not.toBeNull());
 layer.querySelector('.use').click();

 const choose = '[data-folder-choose="1"]';
 await vi.waitFor(() => expect(query(folderSheet)).toBeNull());
 expect(query('[data-folder-drafts] fieldset:nth-child(2)').textContent).toContain('/code/api');
 expect(document.activeElement).toBe(query(choose));
 input('#create-folder-label-1', 'App');
 input('#create-folder-branch-1', 'release');
 input('#create-environment-label', 'Development');
 const draft = async () => {
  await screen.flushDraft();
  return (await readUiRecord(uiAddress({ deviceId: 'd1', view: 'create-workspace', kind: 'draft' }))).value;
 };
 const saved = await draft();

 mocks.call.mockImplementation(async (_method, { path }) => ({
  path, parent: path === '/code/api' ? '/code' : '/', entries: [],
 }));
 for (const dismiss of [
  picker => [...picker.querySelectorAll('button')].find(button => button.textContent === 'Cancel').click(),
  picker => picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
 ]) {
  click(choose);
  const picker = query(folderSheet);
  await vi.waitFor(() => expect(picker.querySelector('.browse-path')?.textContent).toBe('/code/api'));
  picker.querySelector('.browse-nav').click();
  await vi.waitFor(() => expect(picker.querySelector('.browse-path')?.textContent).toBe('/code'));
  expect(await draft()).toEqual(saved);
  dismiss(picker);
  await vi.waitFor(() => expect(query(folderSheet)).toBeNull());
  expect(document.activeElement).toBe(query(choose));
  expect(await draft()).toEqual(saved);
 }

 click(choose);
 const picker = query(folderSheet);
 await vi.waitFor(() => expect(picker.querySelector('#choosecur')).not.toBeNull());
 picker.querySelector('.browse-nav').click();
 await vi.waitFor(() => expect(picker.querySelector('.browse-path')?.textContent).toBe('/code'));
 picker.querySelector('#choosecur').click();
 await vi.waitFor(() => expect(query(folderSheet)).toBeNull());
 expect(document.activeElement).toBe(query(choose));
 saved.environmentDraft.sources[1].path = '/code';
 expect(await draft()).toEqual(saved);
});

it('browses with fs.list only, keeps Back drafts and submits once only on Create',async()=>{
 await open();click('[data-create-new-environment]');expect(query('h3').textContent).toBe('New environment');
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');
 click('[data-folder-add="path"]');await vi.waitFor(()=>expect(query('.use')).not.toBeNull());click('.use');
 expect(mocks.call.mock.calls.map(([method])=>method)).toEqual(['fs.list']);expect(mocks.submit).not.toHaveBeenCalled();
 click('[data-create-next]');expect(query('h3').textContent).toBe('New workspace');expect(document.body.textContent).toContain('(new environment)');
 input('#create-work-input','Ship');click('[data-create-edit]');expect(query('[data-folder-value]').value).toContain('github.com');
 click('[data-create-next]');click('[data-create-go]');click('[data-create-go]');await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledTimes(1));
 expect(mocks.submit.mock.calls[0][0]).toMatchObject({target:{kind:'new-environment',deviceId:'d1'},name:'Ship',environmentDraft:{sources:[{remote:'https://github.com/org/api.git'},{path:'/code/api'}]}});
});
it('saves page 2 in build-ui and validates URL shape locally without requests',async()=>{
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','not a url');click('[data-create-next]');
 expect(query('h3').textContent).toBe('New environment');expect(document.body.textContent).toContain('valid Git remote URL');expect(mocks.call).not.toHaveBeenCalled();
 input('[data-folder-value]','git@github.com:org/api.git');await screen.flushDraft();await screen.detach();screen=null;
 await open({newEnvironment:true,deviceId:'d1'});expect(query('[data-folder-value]').value).toBe('git@github.com:org/api.git');
 expect((await readUiRecord(uiAddress({deviceId:'d1',view:'create-workspace',kind:'draft'}))).value.page).toBe(2);
});
it('retains additional folders in the preselected expanded Advanced section',async()=>{
 const held=snapshot();held.environments=[{id:'e1',deviceId:'d1',name:'Sources',sources:[{path:'/code/api'}]}];mocks.read.mockResolvedValue(held);
 await open({environmentId:'e1',deviceId:'d1',advancedExpanded:true,fixedProject:false});expect(query('[data-create-advanced]').open).toBe(true);
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/extra.git');input('#create-work-input','Board');click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalled());expect(mocks.submit.mock.calls[0][0].addedSources).toMatchObject([{remote:'https://github.com/org/extra.git'}]);
});
it('returns source admission refusals to page 2 with all drafts intact',async()=>{
 mocks.submit.mockImplementation(()=>{throw new Error('source overlaps a registered folder');});
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');click('[data-create-go]');
 await vi.waitFor(()=>expect(query('h3').textContent).toBe('New environment'));expect(query('[data-folder-value]').value).toContain('api.git');expect(document.body.textContent).toContain('source overlaps');
});
it('tracks new-environment writes as durable creation and requires their own capability',async()=>{
 const {isCreationWrite,creationWritesSupported}=await import('../src/core/writeOperationProgress.js');
 expect(isCreationWrite('environment.create')).toBe(true);
 expect(creationWritesSupported({capabilities:['environments']},'environment.create')).toBe(false);
 expect(creationWritesSupported({capabilities:['environments.create']},'environment.create')).toBe(true);
});
it('resumes only the landed environment with retained project drafts and a fresh predecessor link',async()=>{
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');
 click('[data-create-advanced] summary');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/extra.git');click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalled());
 mocks.submit.mockReturnValue({operationId:'two',ready:Promise.resolve(),completion:Promise.resolve(),get:async()=>({})});
 await mocks.progress.mock.calls[0][0].onResumeEnvironment({environment:{environment_id:'landed',name:'API',sources:[{path:'/code/api'}]},operationId:'one'});
 expect(mocks.submit.mock.calls[1][0]).toMatchObject({target:{id:'landed',kind:'environment'},name:'Ship',continues:'one',addedSources:[{remote:'https://github.com/org/extra.git'}]});
 expect(mocks.progress.mock.calls[1][0].operationId).toBe('two');expect(mocks.consume).toHaveBeenCalledWith('d1','one');
});
it('shows Isolation and directories inside collapsed Advanced in fixed-project mode',async()=>{
 const held=snapshot();held.projects=[{id:'p1',deviceId:'d1',name:'Board',sources:[{path:'/existing'}]}];mocks.read.mockResolvedValue(held);
 await open({projectId:'p1',deviceId:'d1'});expect(query('[data-create-advanced]').open).toBe(false);expect(document.body.textContent).toContain('/existing');
});
it('includes New environment in picker arrow navigation',async()=>{
 const held=snapshot();held.environments=[{id:'e1',deviceId:'d1',name:'Sources',sources:[]}];mocks.read.mockResolvedValue(held);
 await open();query('[data-create-target]').focus();document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
 expect(document.activeElement).toBe(query('[data-create-new-environment]'));
});

it.each([{create:true,createProject:false},{create:false,createProject:true}])('opens a usable wizard from partial cached support %j',async features=>{
 const held=snapshot();held.features.d1=features;held.support.d1=features.createProject;held.environments=[{id:'e1',deviceId:'d1',name:'Sources',sources:[]}];mocks.read.mockResolvedValue(held);
 await open({deviceId:'d1',...(features.create?{newEnvironment:true}:{environmentId:'e1',fixedProject:false})});
 expect(query('h3').textContent).toBe(features.create?'New environment':'New workspace');
});
it.each([
 'managed source destination overlaps a project or workspace location',
 'source overlaps a registered project source: /canonical/actual/extra'
])('routes structured added-source refusals without matching literal input: %s',async message=>{
 mocks.submit.mockImplementation(()=>{throw Object.assign(new Error(message),{details:{creation:{step:'sources',source_scope:'project'}}});});
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');
 mocks.call.mockResolvedValueOnce({path:'/links',parent:'/',entries:[{path:'/links/extra',name:'extra',is_git:true}]});
 click('[data-create-advanced] summary');click('[data-folder-add="path"]');await vi.waitFor(()=>expect(query('.use')).not.toBeNull());click('.use');click('[data-create-go]');
 await vi.waitFor(()=>expect(document.body.textContent).toContain(message));expect(query('[data-create-advanced]')?.open).toBe(true);expect(document.body.textContent).toContain('/links/extra');
 expect(query('#create-work-input').value).toBe('Ship');expect(document.body.textContent).toContain(message);
});
it('retains structured source ownership when returning from a terminal refusal',async()=>{
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');
 click('[data-create-advanced] summary');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/extra.git');click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalled());
 await mocks.progress.mock.calls[0][0].onBack({record:{confirmation:{error:{message:'could not clone repository: authentication failed',details:{creation:{step:'sources',source_scope:'project'}}}}}});
 expect(query('[data-create-advanced]')?.open).toBe(true);expect(query('[data-folder-value]').value).toContain('extra.git');
});
it('routes an environment-source refusal to page 2 even when its message mentions a workspace',async()=>{
 mocks.submit.mockImplementation(()=>{throw Object.assign(new Error('managed source destination overlaps a project or workspace location'),{details:{creation:{step:'sources',source_scope:'environment'}}});});
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');click('[data-create-go]');
 await vi.waitFor(()=>expect(query('h3').textContent).toBe('New environment'));expect(query('[data-folder-value]').value).toContain('api.git');
});

it('keeps a selectable draft row through Back, selection, filtering and editing without writes',async()=>{
 const held=snapshot();held.environments=[{id:'e1',deviceId:'d1',name:'Existing',sources:[]}];mocks.read.mockResolvedValue(held);
 await open();expect(document.activeElement.id).toBe('create-workspace-search');click('[data-create-new-environment]');
 expect(query('[data-create-next]').textContent).toBe('Use environment');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');
 click('[data-create-back]');expect(query('[data-create-target][data-kind="new-environment"]')).not.toBeNull();
 expect(query('[data-create-target][aria-pressed="true"]')).toBeNull();
 click('[data-create-edit]');expect(query('[data-folder-value]').value).toContain('api.git');click('[data-create-next]');
 expect(document.activeElement.id).toBe('create-work-input');expect(query('[data-create-target][data-kind="new-environment"]').getAttribute('aria-pressed')).toBe('true');
 click('[data-create-target][data-kind="environment"]');expect(query('[data-kind="new-environment"]').getAttribute('aria-pressed')).toBe('false');
 input('#create-workspace-search','zzzzzz');expect(query('[data-kind="new-environment"]')).not.toBeNull();
 click('[data-create-target][data-kind="new-environment"]');click('[data-create-edit]');expect(query('[data-folder-value]').value).toContain('api.git');
 expect(mocks.submit).not.toHaveBeenCalled();
});
it('creates with a blank workspace name on a new-environment draft',async()=>{
 await open({newEnvironment:true,deviceId:'d1'});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledTimes(1));expect(mocks.submit.mock.calls[0][0]).toMatchObject({name:'',projectName:'api',target:{kind:'new-environment'}});
});
it('restores the editable draft row after reloading on page one',async()=>{
 await open();click('[data-create-new-environment]');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');
 await screen.flushDraft();await screen.detach();screen=null;await open();
 expect(query('[data-create-target][data-kind="new-environment"]')?.getAttribute('aria-pressed')).toBe('true');
 click('[data-create-edit]');expect(query('[data-folder-value]').value).toContain('api.git');
});
const changeDevice=value=>{query('#create-environment-device').value=value;query('#create-environment-device').dispatchEvent(new Event('change'));};
const twoDevices=()=>{
 const held=snapshot();held.devices.push({id:'d2',name:'Desktop'});held.features.d2={...held.features.d1};held.support.d2=true;return held;
};
it('keeps the selected draft target current on edits and Back and submits to the new device',async()=>{
 mocks.read.mockResolvedValue(twoDevices());await open();click('[data-create-new-environment]');changeDevice('d1');
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');click('[data-create-edit]');
 changeDevice('d2');input('#create-environment-label','Revised');input('[data-folder-value]','https://github.com/org/new.git');
 await screen.flushDraft();
 const saved=(await readUiRecord(uiAddress({view:'create-workspace',kind:'draft'}))).value;
 expect(saved.target).toMatchObject({deviceId:'d2',key:'d2/draft',name:'Revised',sources:[{remote:'https://github.com/org/new.git'}]});
 click('[data-create-back]');expect(query('.create-target-summary').textContent).toContain('Revised');expect(query('.create-target-summary').textContent).toContain('Desktop');
 click('[data-create-go]');await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledTimes(1));
 expect(mocks.submit.mock.calls[0][0]).toMatchObject({target:{deviceId:'d2',name:'Revised'},environmentDraft:{deviceId:'d2',name:'Revised'}});
});
it('validates an invalid Git draft row at selection without sending anything',async()=>{
 await open();click('[data-create-new-environment]');click('[data-folder-add="remote"]');input('[data-folder-value]','not a url');click('[data-create-back]');
 click('[data-create-target][data-kind="new-environment"]');
 expect(query('[role="dialog"]').dataset.createPage).toBe('2');expect(query('.create-error').textContent).toContain('valid Git remote URL');expect(mocks.submit).not.toHaveBeenCalled();
});
it('validates a selected draft again on Create after invalid edits and Back',async()=>{
 await open();click('[data-create-new-environment]');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');
 click('[data-create-edit]');input('[data-folder-value]','not a url');click('[data-create-back]');click('[data-create-go]');
 expect(query('[role="dialog"]').dataset.createPage).toBe('2');expect(query('.create-error').textContent).toContain('valid Git remote URL');expect(mocks.submit).not.toHaveBeenCalled();
});
it('keeps selected-environment added folders while editing an unselected draft on another device',async()=>{
 const held=twoDevices();held.environments=[{id:'e1',deviceId:'d1',name:'Existing',sources:[]}];mocks.read.mockResolvedValue(held);
 await open();click('[data-create-target][data-kind="environment"]');click('[data-create-advanced] summary');
 click('[data-folder-add="path"]');await vi.waitFor(()=>expect(query('.use')).not.toBeNull());click('.use');
 click('[data-create-new-environment]');changeDevice('d2');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-back]');
 expect(document.body.textContent).toContain('/code/api');
 click('[data-create-edit]');changeDevice('d1');click('[data-create-back]');
 click('[data-create-go]');await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledTimes(1));
 expect(mocks.submit.mock.calls[0][0]).toMatchObject({target:{kind:'environment',deviceId:'d1'},addedSources:[{path:'/code/api'}]});
});
it('clears only local added-folder paths when selecting a target on a different device',async()=>{
 const held=twoDevices();held.environments=[{id:'e1',deviceId:'d1',name:'Existing',sources:[]}];mocks.read.mockResolvedValue(held);
 await open();click('[data-create-target][data-kind="environment"]');click('[data-create-advanced] summary');
 click('[data-folder-add="path"]');await vi.waitFor(()=>expect(query('.use')).not.toBeNull());click('.use');
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/extra.git');
 click('[data-create-new-environment]');changeDevice('d2');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');
 await screen.flushDraft();const saved=(await readUiRecord(uiAddress({view:'create-workspace',kind:'draft'}))).value;
 expect(saved.addedSources).toMatchObject([{path:''},{remote:'https://github.com/org/extra.git'}]);
});
it('does not inspect device status when projecting a new-environment draft',async()=>{
 const {draftEnvironmentTarget}=await import('../src/core/createWorkspaceEnvironmentDraft.js');
 const device={id:'d1',name:'Laptop',get status(){throw new Error('connection state read');}};
 expect(draftEnvironmentTarget({deviceId:'d1',name:'API',sources:[]},[device])).toMatchObject({deviceId:'d1',name:'API'});
});

it('preserves project-only intent when resuming after the environment landed', async()=>{
 const data=snapshot();data.features.d1.projectOnly=true;
 mocks.read.mockResolvedValue(data);
 await open({projectOnly:true,newEnvironment:true,deviceId:'d1'});
 expect(query('#create-environment-isolation')).not.toBeNull();
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://example.org/platform.git');
 click('[data-create-next]');
 expect(query('#create-work-isolation')).toBeNull();
 click('[data-create-go]');await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalledOnce());
 expect(mocks.submit.mock.calls[0][0].draft.withoutWorkspace).toBe(true);
 await mocks.progress.mock.calls[0][0].onResumeEnvironment({environment:{environment_id:'env',name:'Platform'},operationId:'one'});
 expect(mocks.submit.mock.calls[1][0]).toMatchObject({target:{kind:'environment',id:'env'},continues:'one',
   withoutWorkspace:true,draft:{withoutWorkspace:true,landed:{environmentCreationOperationId:'one'}}});
});

it('opens the most recent environment once, selects a new draft and adds a project-only remote', async()=>{
 const data=snapshot();
 data.features.d1.projectOnly=true;
 data.environments=['Alpha','Zulu'].map(id=>({id,name:id,deviceId:'d1'}));
 data.visits=[{kind:'environment',key:'d1/Zulu',at:Date.now()}];
 mocks.read.mockResolvedValue(data);
 await open({projectOnly:true});
 const menu=query('#create-project-environment');
 expect(menu.value).toBe('d1/Zulu');
 expect(menu.classList.contains('create-picker')).toBe(true);
 expect([...menu.options].filter(o=>o.value!=='new').map(o=>o.textContent)).toEqual(['Zulu · Laptop','Alpha · Laptop']);
 expect(query('[data-create-new-environment], [data-create-advanced], #create-workspace-search')).toBeNull();
 expect(query('[data-project-agent-picker] button')).not.toBeNull();
 menu.value='new';menu.dispatchEvent(new Event('change'));
 click('[data-folder-add="remote"]');input('[data-folder-value]','https://example.org/new.git');
 click('[data-create-next]');
 expect(query('#create-project-environment').selectedOptions[0].textContent).toMatch(/new.*Laptop/);
 click('[data-folder-add="remote"]');
 expect(document.activeElement).toBe(query('[data-folder-value]'));
 input('[data-folder-value]','https://example.org/extra.git');
 click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledOnce());
 expect(mocks.submit.mock.calls[0][0]).toMatchObject({target:{kind:'new-environment',sources:[{name:'new'}]},addedSources:[{name:'extra'}]});
});

it('does not send hidden extra sources after switching to an older bridge', async()=>{
 const current=twoDevices();
 current.features.d1.projectOnly=true;
 current.features.d2.addedSources=false;
 current.environments=[{id:'a',name:'A',deviceId:'d1'},{id:'b',name:'B',deviceId:'d2'}];
 mocks.read.mockResolvedValue(current);
 await open({projectOnly:true});
 const choose=(selector,value)=>{const field=query(selector);field.value=value;field.dispatchEvent(new Event('change'));};
 click('[data-folder-add="remote"]');
 input('[data-folder-value]','https://example.org/extra.git');
 choose('#create-project-environment','d2/b');
 expect(query('[data-folder-value]')).toBeNull();
 click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.submit).toHaveBeenCalledOnce());
 expect(mocks.submit.mock.calls[0][0].addedSources).toEqual([]);
});

it("does not open a previous space's wizard when its cached targets arrive late", async () => {
  const {watchSpaceSelection} = await import("../src/core/spaceView.js");
  const {openSpace} = await import("../src/core/spaces.js");
  const stop = watchSpaceSelection();
  try {
    const opening = open({newEnvironment:true, deviceId:"d1"});
    openSpace("studio");
    await opening;
    expect(query("#create-scrim")).toBeNull();
  } finally {
    openSpace("default");
    stop();
  }
});
