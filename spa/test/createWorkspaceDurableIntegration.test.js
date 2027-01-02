// @vitest-environment jsdom
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {IDBFactory,IDBKeyRange} from 'fake-indexeddb';
const mocks=vi.hoisted(()=>({service:null,liveFlags:{},progress:vi.fn(),legacy:vi.fn(),navigate:vi.fn()}));
vi.mock('../src/core/changeEvents.js',async original=>({...await original(),bridgeCapabilities:()=>({environments:mocks.liveFlags})}));
vi.mock('../src/app.js',()=>({go:mocks.navigate}));
vi.mock('../src/devices.js',()=>({onDevicesChanged:()=>()=>{}}));
vi.mock('../src/core/writeOperationRuntime.js',async original=>({...await original(),deviceWriteOperations:()=>mocks.service}));
vi.mock('../src/core/inboxDevices.js',()=>({deviceCall:()=>mocks.legacy,deviceCatalog:async()=>null}));
vi.mock('../src/core/createWorkspaceProgress.js',()=>({openCreateWorkspaceProgress:mocks.progress}));
vi.mock('../src/core/motion.js',()=>({reveal:async el=>{el.hidden=false;},hide:async el=>{el.hidden=true;},settleHidden:()=>{}}));
import {App} from '../src/appState.js';
import {openCreateWorkspaceWizard} from '../src/core/createWorkspaceWizard.js';
import {readCreateWorkspaceTargets} from '../src/core/createWorkspaceTargets.js';
import {createWorkspaceWizardModel} from '../src/core/createWorkspaceWizardModel.js';
import {createWriteOperationCache,wipePendingOperations} from '../src/core/writeOperationCache.js';
import {createWriteOperationService} from '../src/core/writeOperations.js';
import {rememberEnvironmentSupport} from '../src/core/environmentSupport.js';
import {writeCached,wipeCache} from '../src/core/localCache.js';
import {wipeUiRecords} from '../src/core/localUiStore.js';
const identity={accountId:'integration',deviceId:'d1',principalId:'user'};
const combinations=[{create:true,createProject:false},{create:false,createProject:true},{create:true,createProject:true},{create:false,createProject:false}];
let screen,cache,raw,greeting;
let progressScreens=[];
const query=selector=>document.querySelector(selector);
const click=selector=>query(selector).click();
const input=(selector,value)=>{query(selector).value=value;query(selector).dispatchEvent(new Event('input'));};
const open=async options=>{screen=openCreateWorkspaceWizard(options);await screen.ready;};
beforeEach(async()=>{
 globalThis.indexedDB=new IDBFactory();globalThis.IDBKeyRange=IDBKeyRange;sessionStorage.clear();await wipeCache();await wipeUiRecords();await wipePendingOperations();document.body.innerHTML='';vi.clearAllMocks();
 progressScreens=[];App.devices=[{id:'d1',name:'Laptop'}];mocks.progress.mockReturnValue({ready:Promise.resolve(),close:vi.fn()});
 mocks.legacy.mockReset().mockResolvedValue({workspace_id:'legacy-workspace',project_id:'p1',status:'ready'});
 await writeCached({deviceId:'d1',entityId:'',kind:'projects'},[{project_id:'p1',name:'Board',environment_id:'e1',sources:[{path:'/code/api'}]}]);
 await writeCached({deviceId:'d1',entityId:'',kind:'environments'},[{environment_id:'e1',name:'Sources',sources:[{path:'/code/api'}],project_ids:['p1']}]);
});
afterEach(async()=>{const cancel=query('[data-create-cancel]');if(cancel&&!cancel.disabled){cancel.click();await vi.waitFor(()=>expect(query('[data-create-cancel]')).toBeNull());}await Promise.all(progressScreens.map(progress=>progress.close()));await screen?.close();screen=null;await mocks.service?.close();mocks.service=null;});
async function bind(flags,refusal){
 mocks.liveFlags=flags;
 await rememberEnvironmentSupport('d1',{environments:{list:true,...flags,addedSources:true}});
 greeting={bridge_epoch:'epoch',journal_incarnation:'journal',capabilities:['bridge.epoch',...(flags.create?['environments.create']:[]),...(flags.createProject?['environments']:[]),...(flags.projectOnly?['project_only_creation']:[])],ack_confirm_methods:['environment.create','environment.create_project','workspace.create']};
 raw=vi.fn(async(method,_params,options)=>{
  if(method.startsWith('writes.'))return {journal_incarnation:'journal',operations:[]};
  if(refusal)throw refusal;
  return {ok:true,bridge_epoch:'epoch',write:{phase:'ack',state:'accepted',revision:1,operation_id:options.write.operation_id}};
 });
 await startService();
}
async function startService(){
 cache=createWriteOperationCache(identity);mocks.service=createWriteOperationService({...identity,cache});
 await mocks.service.bind({session:{callRaw:raw,onWriteFrame:()=>()=>{}},greeting,active:()=>true});
}
async function expectDurable(method){
 await vi.waitFor(()=>expect(raw.mock.calls.filter(([name])=>name===method)).toHaveLength(1));
 const operationId=raw.mock.calls.find(([name])=>name===method)[2].write.operation_id;
 const row=await cache.get(operationId);expect(row).toBeDefined();expect(row.request.method).toBe(method);
 const progress=[{step:method==='environment.create'?'environment':'workspace',state:'running'}];
 await mocks.service.handleFrame({type:'writes.progress',bridge_epoch:'epoch',operation_id:row.operationId,progress});
 expect((await cache.get(row.operationId)).progress).toEqual(progress);
 await mocks.service.handleFrame({type:'writes.confirmed',bridge_epoch:'epoch',operation_id:row.operationId,state:'succeeded',revision:2,result:{workspace:{id:'created-workspace',project_id:'p1'}}});
 expect((await cache.get(row.operationId)).state).toBe('succeeded');
}
it.each(combinations)('offers and submits a usable creation for partial support %j',async flags=>{
 await bind(flags);
 const snapshot=await readCreateWorkspaceTargets();const model=createWorkspaceWizardModel(snapshot);
 const environments=model.sections.filter(section=>section.kind==='environments').flatMap(section=>section.targets);
 expect(environments).toHaveLength(flags.createProject?1:0);
 expect(model.newEnvironmentDevices).toHaveLength(flags.create?1:0);
 if(flags.create){
  await open({deviceId:'d1',newEnvironment:true});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');click('[data-create-go]');await expectDurable('environment.create');
 }else if(flags.createProject){
  await open({deviceId:'d1',environmentId:'e1',fixedProject:false});input('#create-work-input','Ship');click('[data-create-go]');await expectDurable('environment.create_project');
 }else{
  await open({deviceId:'d1',projectId:'p1'});input('#create-work-input','Ship');click('[data-create-go]');await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('workspace.create',expect.objectContaining({project_id:'p1'})));
 }
});
it.each(combinations)('submits a fixed-project workspace through its own supported path for %j',async flags=>{
 await bind(flags);await open({deviceId:'d1',projectId:'p1',fixedProject:true});input('#create-work-input','Ship');click('[data-create-go]');
 if(flags.createProject)await expectDurable('workspace.create');
 else {await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('workspace.create',expect.objectContaining({project_id:'p1'})));expect(raw.mock.calls.filter(([name])=>name==='workspace.create')).toHaveLength(0);}
});
it.each(combinations.filter(flags=>flags.createProject))('submits the offered existing-environment target for %j',async flags=>{
 await bind(flags);await open({deviceId:'d1',fixedProject:false});click('[data-create-target][data-kind="environment"]');input('#create-work-input','Ship');click('[data-create-go]');await expectDurable('environment.create_project');
});
it.each([false, true])('creates and opens a new project with newEnvironment=%s', async fresh => {
 const deviceId = 'd1';
 const method = fresh ? 'environment.create' : 'environment.create_project';
 if (fresh) await writeCached({deviceId, entityId:'', kind:'environments'}, []);
 App.devices.push({id:'d2', name:'Other machine'});
 await rememberEnvironmentSupport('d2', {environments:{list:true, create:true, createProject:true}});
 await writeCached({deviceId:'d2', entityId:'', kind:'environments'}, [{environment_id:'e1', name:'Other sources'}]);
 await bind({create:true, createProject:true});
 await open({deviceId, projectOnly:true});
 expect(query('[data-kind="project"]')).toBeNull();
 expect(document.body.textContent).not.toContain('Other sources');
 if (fresh) {
  expect(query('[data-create-target]')).toBeNull();
  expect(query('h3').textContent).toBe('New environment');
  expect(query('#create-environment-device')).toBeNull();
  click('[data-folder-add="remote"]');
  input('[data-folder-value]', 'https://github.com/example/docs.git');
  click('[data-create-next]');
 } else {
  expect(query('#create-project-environment').value).toBe('d1/e1');
 }
 input('#create-work-input', 'Documentation');
 click('[data-create-go]');
 await vi.waitFor(() => expect(raw.mock.calls.filter(([name]) => name === method)).toHaveLength(1));
 const [, params, options] = raw.mock.calls.find(([name]) => name === method);
 const projectParams = {name:'Documentation', workspace:{name:'Documentation'}};
 if (fresh) expect(params).toMatchObject({sources:[{remote:'https://github.com/example/docs.git'}], project:projectParams});
 else expect(params).toMatchObject({environment_id:'e1', ...projectParams});
 expect(raw.mock.calls.filter(([name]) => !name.startsWith('writes.')).map(([name]) => name)).toEqual([method]);

 const operationId = options.write.operation_id;
 const result = {project:{project_id:'new-project', name:'Documentation'},
  workspace:{id:'first-workspace', project_id:'new-project'}};
 await mocks.service.handleFrame({type:'writes.confirmed', bridge_epoch:'epoch', operation_id:operationId,
  state:'succeeded', revision:2, result});
 await vi.waitFor(() => expect(mocks.progress).toHaveBeenCalledWith(expect.objectContaining({deviceId, operationId})));
 await mocks.progress.mock.calls.at(-1)[0].onOpenWorkspace({record:await cache.get(operationId), workspace:result.workspace});
 expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({deviceId, name:'workspace',
  projectId:'new-project', workspaceId:'first-workspace'}));
});

it('retains bounded admission source details in the rejected promise, durable cache and reloaded wizard',async()=>{
 const creation={step:'sources',source_scope:'project'};
 const refusal=Object.assign(new Error('managed source destination overlaps a project or workspace location'),{error_code:'internal',retryable:false,details:{creation:{...creation,private_payload:'discard me'},unrelated:'x'.repeat(100000)}});
 await bind({create:true,createProject:true},refusal);const submit=vi.spyOn(mocks.service,'submit');
 await open({deviceId:'d1',newEnvironment:true});click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');input('#create-work-input','Ship');
 click('[data-create-advanced] summary');click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/extra.git');click('[data-create-go]');
 await vi.waitFor(()=>expect(submit).toHaveBeenCalledTimes(1));
 await expect(submit.mock.results[0].value).rejects.toMatchObject({details:{creation}});
 await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalled());
 const oldId=mocks.progress.mock.calls.at(-1)[0].operationId;
 expect((await cache.get(oldId)).confirmation.error.details).toEqual({creation});
 await screen.close();screen=null;await mocks.service.close();await startService();
 const reloaded=await cache.get(oldId);expect(reloaded.confirmation.error.details).toEqual({creation});
 await open({deviceId:'d1',newEnvironment:true});
 await mocks.progress.mock.calls.at(-1)[0].onBack({record:reloaded,operationId:oldId});
 expect(query('[data-create-advanced]')?.open).toBe(true);expect(query('#create-work-input').value).toBe('Ship');expect(query('[data-folder-value]').value).toContain('extra.git');
});

async function failedCreation(flags, landed, initialMethod='environment.create', projectOnly=false) {
 await bind({create:true,createProject:true,projectOnly});
 const options=initialMethod==='environment.create' ? {deviceId:'d1',newEnvironment:true,projectOnly}
  : initialMethod==='workspace.create' ? {deviceId:'d1',projectId:'p1',fixedProject:true}
  : {deviceId:'d1',environmentId:'e1',fixedProject:false};
 await open(options);
 if(initialMethod==='environment.create'){click('[data-folder-add="remote"]');input('[data-folder-value]','https://github.com/org/api.git');click('[data-create-next]');}
 input('#create-work-input','Ship');click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalled());
 const oldId=mocks.progress.mock.calls.at(-1)[0].operationId;
 const environment={environment_id:'landed-env',name:'API',sources:[{path:'/code/api'}],project_ids:[]};
 const project={project_id:'landed-project',name:'Ship',environment_id:'landed-env',environment_name:'API',sources:[{path:'/code/api'}]};
 const details=landed==='environment'?{environment}:landed==='project'?{project,...(initialMethod==='environment.create'?{environment}:{})}:{};
 await mocks.service.handleFrame({type:'writes.confirmed',bridge_epoch:'epoch',operation_id:oldId,revision:2,state:'failed',effect:landed==='none'?'unapplied':'partial',error:{code:'creation_failed',message:'recorded creation failure',details}});
 await screen.close();screen=null;await mocks.service.close();await bind(flags);
 const {openCreateWorkspaceProgress}=await vi.importActual('../src/core/createWorkspaceProgress.js');
 mocks.progress.mockImplementation(options=>{const progress=openCreateWorkspaceProgress({...options,autoOpenDelay:0});progressScreens.push(progress);return progress;});
 await open(options);await progressScreens.at(-1).ready;
 return oldId;
}
const recoveryCases=combinations.flatMap(flags=>['environment','project'].map(landed=>({flags,landed})));
it.each(recoveryCases)('offers and completes only a supported provision continuation for %j',async({flags,landed})=>{
 const oldId=await failedCreation(flags,landed);
 const action=landed==='environment'?'resume':'retry';
 const method=landed==='environment'?'environment.create_project':'workspace.create';
 expect(document.body.textContent).toContain('recorded creation failure');
 const button=query(`[data-progress-action="${action}"]`);
 if(flags.createProject){
  expect(button).not.toBeNull();button.click();await expectDurable(method);
  const next=(await cache.list()).find(row=>row.operationId!==oldId&&row.request.method===method);
  expect(next.request.params.continues).toBe(oldId);expect(next.operationId).not.toBe(oldId);
 }else{
  expect(button).toBeNull();expect(query('[data-progress-action="close"]')).not.toBeNull();
  expect(document.body.textContent).toContain('Update Build');
  click('[data-progress-action="close"]');await vi.waitFor(()=>expect(query('[role="dialog"]')).toBeNull());
  expect((await cache.get(oldId)).dismissed).not.toBe(true);expect((await cache.get(oldId)).state).toBe('failed');
  expect(raw.mock.calls.filter(([name])=>!name.startsWith('writes.'))).toHaveLength(0);
 }
});
it.each(recoveryCases)('offers and completes only a supported discard for %j',async({flags,landed})=>{
 const oldId=await failedCreation(flags,landed);
 const action=landed==='environment'?'discardEnvironment':'discard';
 const method=landed==='environment'?'environment.discard_unused':'project.discard_unused';
 const supported=landed==='environment'?flags.create:flags.createProject;
 const button=query(`[data-progress-action="${action}"]`);
 if(supported){
  expect(button).not.toBeNull();button.click();await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith(method,expect.objectContaining({creation_operation_id:oldId})));
  await vi.waitFor(()=>expect(query('[role="dialog"]')).toBeNull());
 }else{
  expect(button).toBeNull();expect(query('[data-progress-action="close"]')).not.toBeNull();
  expect((await cache.get(oldId)).dismissed).not.toBe(true);expect(mocks.legacy).not.toHaveBeenCalled();
 }
});
const backCases=combinations.flatMap(flags=>['environment.create','environment.create_project','workspace.create'].map(method=>({flags,method})));
it.each(backCases)('offers Back and resubmission only when its original method is supported: %j',async({flags,method})=>{
 const oldId=await failedCreation(flags,'none',method);
 const supported=method==='environment.create'?flags.create:flags.createProject;
 const back=query('[data-progress-action="back"]');
 if(supported){
  expect(back).not.toBeNull();back.click();await vi.waitFor(()=>expect(query('#create-work-input, [data-create-next]')).not.toBeNull());
  if(query('[data-create-next]'))click('[data-create-next]');
  click('[data-create-go]');await expectDurable(method);
  const next=(await cache.list()).find(row=>row.operationId!==oldId&&row.request.method===method);expect(next.request.params.continues).toBe(oldId);
 }else{
  expect(back).toBeNull();expect(query('[data-progress-action="close"]')).not.toBeNull();
  expect((await cache.get(oldId)).dismissed).not.toBe(true);expect(document.body.textContent).toContain('recorded creation failure');
 }
});

async function failWorkspaceRetry(message) {
 return failContinuation('retry',message,{workspace:null},'unapplied');
}
async function failContinuation(action,message,details,effect) {
 const prior=mocks.progress.mock.calls.at(-1)[0].operationId;
 click(`[data-progress-action="${action}"]`);
 await vi.waitFor(()=>expect(mocks.progress.mock.calls.at(-1)[0].operationId).not.toBe(prior));
 const id=mocks.progress.mock.calls.at(-1)[0].operationId;
 await progressScreens.at(-1).ready;
 await mocks.service.handleFrame({type:'writes.confirmed',bridge_epoch:'epoch',operation_id:id,revision:2,state:'failed',effect,error:{code:'creation_failed',message,details}});
 await vi.waitFor(()=>expect(query('h3').textContent).toBe('Failed'));
 return id;
}
const projectFailure=error=>`Project Ship was created. Its workspace was not: ${error}`;
const fullSupport={create:true,createProject:true};
it('a second workspace failure still names the project that landed',async()=>{
 await failedCreation(fullSupport,'project','environment.create_project');
 await failWorkspaceRetry('second checkout refused');
 expect(query('[role="status"]').textContent).toBe(projectFailure('second checkout refused'));
});
it('a third workspace failure shows the latest error',async()=>{
 await failedCreation(fullSupport,'project','environment.create_project');
 await failWorkspaceRetry('second checkout refused');
 await failWorkspaceRetry('third source missing <api>');
 expect(query('[role="status"]').textContent).toBe(projectFailure('third source missing <api>'));
 expect(query('api')).toBeNull();
});
it('a repeated failure after environment.create names the environment and the project',async()=>{
 await failedCreation(fullSupport,'project');
 await failWorkspaceRetry('second checkout refused');
 expect(query('[role="status"]').textContent).toBe(`Environment API was created. ${projectFailure('second checkout refused')}`);
});
it('a reopened repeated failure still names what landed',async()=>{
 const original=await failedCreation(fullSupport,'project');
 const id=await failWorkspaceRetry('latest recovered error');
 await reloadFailure();
 expect((await cache.get(id)).draft.landed).toMatchObject({project:{project_id:'landed-project',name:'Ship'},environment:{environment_id:'landed-env',name:'API'},creationOperationId:original});
 expect(mocks.progress.mock.calls.at(-1)[0].operationId).toBe(id);
 expect(query('[role="status"]').textContent).toBe(`Environment API was created. ${projectFailure('latest recovered error')}`);
 click('[data-progress-action="discard"]');
 await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('project.discard_unused',{project_id:'landed-project',creation_operation_id:original}));
});
it('a repeated failure keeps retry keep and discard on the landed project',async()=>{
 const original=await failedCreation(fullSupport,'project','environment.create_project');
 await failWorkspaceRetry('second checkout refused');
 const id=await failWorkspaceRetry('third checkout refused');
 expect([...document.querySelectorAll('[data-progress-action]')].slice(0,-1).map(button=>button.textContent)).toEqual(['Try the workspace again','Keep it','Discard this project']);
 const row=await cache.get(id);expect(row.request.params.project_id).toBe('landed-project');
 click('[data-progress-action="discard"]');
 await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('project.discard_unused',{project_id:'landed-project',creation_operation_id:original}));
 await vi.waitFor(()=>expect(query('[role="dialog"]')).toBeNull());
 expect((await cache.get(id)).dismissed).toBe(true);
});
it('Keep it consumes a repeated failure without discarding its landed project',async()=>{
 await failedCreation(fullSupport,'project','environment.create_project');
 const id=await failWorkspaceRetry('second checkout refused');
 click('[data-progress-action="keep"]');
 await vi.waitFor(()=>expect(query('[role="dialog"]')).toBeNull());
 expect((await cache.get(id)).dismissed).toBe(true);expect(mocks.legacy).not.toHaveBeenCalled();
 expect((await readCreateWorkspaceTargets()).attempts).toEqual([]);
});
it('a failure that landed nothing shows the real error',async()=>{
 await failedCreation(fullSupport,'none','workspace.create');
 expect(query('[role="status"]').textContent).toBe('Nothing was created: recorded creation failure');
 expect([...document.querySelectorAll('[data-progress-action]')].map(button=>button.dataset.progressAction)).toEqual(['back','close']);
});

async function failResumedProject(message,projectLanded=true) {
 const project={project_id:'landed-project',name:'Ship',environment_id:'landed-env',sources:[{path:'/code/api'}]};
 return failContinuation('resume',message,projectLanded?{project,workspace:null}:{workspace:null},projectLanded?'partial':'unapplied');
}
const environmentProjectFailure=error=>`Environment API was created. ${projectFailure(error)}`;
const environmentOnlyFailure=error=>`Environment API was created with no projects yet: ${error}`;
const recoveryActionLabels=()=>[...document.querySelectorAll('[data-progress-action]')].slice(0,-1).map(button=>button.textContent);
async function reloadFailure() {
 await screen.close();screen=null;await Promise.all(progressScreens.map(progress=>progress.close()));
 await mocks.service.close();await startService();
 await open({deviceId:'d1'});await progressScreens.at(-1).ready;
}
it('a workspace failure after resume names the environment and the project',async()=>{
 await failedCreation(fullSupport,'environment');
 await failResumedProject('resumed checkout refused');
 expect(query('[role="status"]').textContent).toBe(environmentProjectFailure('resumed checkout refused'));
 expect(recoveryActionLabels()).toEqual(['Try the workspace again','Keep it','Discard this project']);
});
it('a repeated workspace failure after resume still names the environment',async()=>{
 const original=await failedCreation(fullSupport,'environment');
 const resumed=await failResumedProject('resumed checkout refused');
 for(const message of ['first retry refused','second retry refused','third retry refused']){
  const id=await failWorkspaceRetry(message);
  expect(query('[role="status"]').textContent).toBe(environmentProjectFailure(message));
  expect(recoveryActionLabels()).toEqual(['Try the workspace again','Keep it','Discard this project']);
  expect((await cache.get(id)).draft.landed).toMatchObject({environment:{environment_id:'landed-env'},project:{project_id:'landed-project'},creationOperationId:resumed,environmentCreationOperationId:original});
 }
});
it('a resumed project failure that lands nothing still names the environment',async()=>{
 const original=await failedCreation(fullSupport,'environment');
 const id=await failResumedProject('resumed project refused',false);
 expect((await cache.get(id)).request.method).toBe('environment.create_project');
 expect(query('[role="status"]').textContent).toBe(environmentOnlyFailure('resumed project refused'));
 expect(recoveryActionLabels()).toEqual(['Resume','Keep the environment','Discard the environment']);
 await reloadFailure();
 expect(query('[role="status"]').textContent).toBe(environmentOnlyFailure('resumed project refused'));
 const next=await failResumedProject('another project refusal',false);
 expect(query('[role="status"]').textContent).toBe(environmentOnlyFailure('another project refusal'));
 expect((await cache.get(next)).draft.landed).toMatchObject({environment:{environment_id:'landed-env'},environmentCreationOperationId:original});
});
it.each([true,false])("discard after resume uses each resource's own creation operation",async projectLanded=>{
 const original=await failedCreation(fullSupport,'environment');
 const resumed=await failResumedProject('resumed refusal',projectLanded);
 expect(resumed).not.toBe(original);
 await reloadFailure();
 if(projectLanded){
  await failWorkspaceRetry('retry refused');
  click('[data-progress-action="discard"]');
  await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('project.discard_unused',{project_id:'landed-project',creation_operation_id:resumed}));
 }else{
  click('[data-progress-action="discardEnvironment"]');
  await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('environment.discard_unused',{environment_id:'landed-env',creation_operation_id:original}));
 }
 await vi.waitFor(()=>expect(query('[role="dialog"]')).toBeNull());
});
it('a reopened failure can retry and still names what landed',async()=>{
 const original=await failedCreation(fullSupport,'environment');
 const resumed=await failResumedProject('resumed checkout refused');
 const before=await failWorkspaceRetry('before reload refusal');
 const landed=(await cache.get(before)).draft.landed;
 await reloadFailure();
 expect(mocks.progress.mock.calls.at(-1)[0].operationId).toBe(before);
 const after=await failWorkspaceRetry('after reload refusal');
 expect(query('[role="status"]').textContent).toBe(environmentProjectFailure('after reload refusal'));
 const row=await cache.get(after);
 expect(row.request.params).toMatchObject({project_id:'landed-project',continues:before});
 expect(row.draft.landed).toEqual(landed);
 expect(row.draft.landed).toMatchObject({environment:{environment_id:'landed-env',name:'API'},project:{project_id:'landed-project',name:'Ship'},creationOperationId:resumed,environmentCreationOperationId:original});
});

const savedAgent = {provider:'codex_app_server',model:'gpt-6-sol',effort:'high'};
const seedProjectCatalog = () => writeCached({deviceId:'d1',entityId:'',kind:'models'}, {
 default_provider:'codex_app_server',providers:[{id:'codex_app_server',installed:true,
 models:[{id:'gpt-6-sol',label:'GPT-6 Sol',supports_effort:true,efforts:['low','high']}]}],
});

it('fills a cold settings cache from the selected device and submits the shown default', async()=>{
 await seedProjectCatalog();
 mocks.legacy.mockResolvedValueOnce({project_agent:savedAgent});
 await bind({createProject:true,projectOnly:true});
 await open({projectOnly:true});
 await vi.waitFor(()=>expect(query('.project-agent-picker-trigger').textContent).toContain('GPT-6 Sol · high'));
 click('[data-create-go]');
 await vi.waitFor(()=>expect(mocks.progress).toHaveBeenCalledOnce());
 const {request}=await cache.get(mocks.progress.mock.calls[0][0].operationId);
 expect(request.params.project_agent).toEqual(savedAgent);
});

async function openAgentRepair(projectOnly) {
 const flags = {create:true, createProject:true, projectOnly:true};
 const options = {deviceId:'d1', environmentId:'e1', projectOnly};
 if(projectOnly){
  await seedProjectCatalog();
  await writeCached({deviceId:'d1',entityId:'',kind:'settings'},{project_agent:savedAgent});
 }
 await bind(flags);
 await open(options);
 input('#create-work-input','Ship');
 click('[data-create-go]');
 await vi.waitFor(() => expect(mocks.progress).toHaveBeenCalled());
 const operationId = mocks.progress.mock.calls.at(-1)[0].operationId;
 const {request} = await cache.get(operationId);
 expect(request.params.project_agent).toEqual(projectOnly ? savedAgent : {provider:'claude_adk'});
 expect(request.params.workspace).toEqual(projectOnly ? undefined : {name:'Ship'});
 const project = {project_id:'landed', environment_id:'e1', name:'Ship'};
 await mocks.service.handleFrame({type:'writes.confirmed', bridge_epoch:'epoch', operation_id:operationId,
  revision:2, state:'failed', effect:'partial', error:{code:'creation_failed', message:'Agent unavailable',
   details:{project, creation:{step:'agent'}}}});
 await screen.close();
 await mocks.service.close();
 await bind(flags);
 const {openCreateWorkspaceProgress} = await vi.importActual('../src/core/createWorkspaceProgress.js');
 mocks.progress.mockImplementation(config => {
  const progress = openCreateWorkspaceProgress({...config, autoOpenDelay:0});
  progressScreens.push(progress);
  return progress;
 });
 await open(options);
 await progressScreens.at(-1).ready;
 mocks.legacy.mockResolvedValueOnce({project_id:'landed', entity_id:'owner'})
  .mockResolvedValueOnce({entity_id:'owner', pinned_agent_id:'pin', agents:[{id:'pin', conversation_id:'thread', project_role:'coordinator'}]});
 return operationId;
}

it.each([true, false])('repairs a missing agent on the saved project after reload (projectOnly=%s)', async projectOnly => {
 const operationId = await openAgentRepair(projectOnly);
 click('[data-progress-action="retryAgent"]');
 if(projectOnly) {
  await vi.waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(expect.objectContaining({
   name:'project', projectId:'landed', agent:'pin'})));
  expect(raw.mock.calls.filter(([method]) => !method.startsWith('writes.'))).toEqual([]);
 } else {
  await expectDurable('workspace.create');
  expect(raw.mock.calls.find(([method]) => method === 'workspace.create')[1]).toMatchObject({project_id:'landed', continues:operationId});
 }
 expect(mocks.legacy.mock.calls).toEqual([
  ...(projectOnly ? [] : [['settings.get']]),
  ['project.ensure_conversation',{project_id:'landed',...(projectOnly ? savedAgent : {provider:'claude_adk'})}],
  ['agent.list',{entity_id:'owner', include_project_workers:true}],
 ]);
 expect(raw.mock.calls.some(([method]) => method.startsWith('environment.'))).toBe(false);
});

it.each([true,false])('resumes only the missing project after an environment landed (capability=%s)',async supported=>{
 const flags={create:true,createProject:true,projectOnly:supported};
 const original=await failedCreation(flags,'environment','environment.create',true);
 const prior=(await cache.get(original)).request.params.project;
 expect(prior).toEqual({name:'Ship',project_agent:{provider:'claude_adk'}});
 expect(document.body.textContent).not.toMatch(/workspace/i);
 const resume=query('[data-progress-action="resume"]');
 if(!supported) {
  expect(resume).toBeNull();
  expect(document.body.textContent).toContain('Update Build');
  return;
 }
 resume.click();
 await vi.waitFor(()=>expect(raw.mock.calls.some(([method])=>method==='environment.create_project')).toBe(true));
 const requests=raw.mock.calls.filter(([method])=>!method.startsWith('writes.'));
 expect(requests).toHaveLength(1);
 expect(requests[0][1]).toEqual({...prior,environment_id:'landed-env',continues:original});
});

it('omits discard when a separately repaired agent survives a failed workspace and reload', async () => {
 const original = await openAgentRepair(false);
 expect(recoveryActionLabels()).toContain('Discard this project');
 const id = await failContinuation('retryAgent','checkout refused',{workspace:null},'unapplied');
 expect((await cache.get(id)).request).toMatchObject({method:'workspace.create',params:{project_id:'landed',continues:original}});
 expect(mocks.legacy.mock.calls.map(([method])=>method)).toEqual(['settings.get','project.ensure_conversation','agent.list']);
 const safeActions = ['Try the workspace again','Keep it'];
 expect(recoveryActionLabels()).toEqual(safeActions);
 await reloadFailure();
 expect(recoveryActionLabels()).toEqual(safeActions);
 await failWorkspaceRetry('second checkout refused');
 expect(recoveryActionLabels()).toEqual(safeActions);
});

it('keeps a pending device default through the environment editor',async()=>{
 await seedProjectCatalog();
 const pending=Promise.withResolvers();
 mocks.legacy.mockReturnValueOnce(pending.promise);
 await bind({create:true,createProject:true,projectOnly:true});
 await open({projectOnly:true});
 await vi.waitFor(()=>expect(mocks.legacy).toHaveBeenCalledWith('settings.get'));
 const menu=query('#create-project-environment');
 menu.value='new';menu.dispatchEvent(new Event('change'));
 await screen.flushDraft();
 pending.resolve({project_agent:savedAgent});
 click('[data-create-back]');
 await vi.waitFor(()=>expect(query('.project-agent-picker-trigger').textContent).toContain('GPT-6 Sol · high'));
});
