// @vitest-environment jsdom
// Real wizard, progress sheet, write cache and drafts; only the wire is a stub.
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {IDBFactory,IDBKeyRange} from 'fake-indexeddb';
const mocks=vi.hoisted(()=>({services:{},navigate:vi.fn()}));
const flags={list:true,create:true,createProject:true};
vi.mock('../src/core/changeEvents.js',async original=>({...await original(),bridgeCapabilities:()=>({environments:{list:true,create:true,createProject:true}})}));
vi.mock('../src/app.js',()=>({go:mocks.navigate}));
vi.mock('../src/devices.js',()=>({onDevicesChanged:()=>()=>{}}));
vi.mock('../src/core/writeOperationRuntime.js',async original=>({...await original(),deviceWriteOperations:id=>mocks.services[id] || null}));
vi.mock('../src/core/motion.js',async original=>({...await original(),reveal:async el=>{el.hidden=false;},hide:async el=>{el.hidden=true;},settleHidden:()=>{}}));
import {App} from '../src/appState.js';
import {openCreateWorkspaceWizard} from '../src/core/createWorkspaceWizard.js';
import {createWriteOperationCache,wipePendingOperations} from '../src/core/writeOperationCache.js';
import {createWriteOperationService} from '../src/core/writeOperations.js';
import {rememberEnvironmentSupport} from '../src/core/environmentSupport.js';
import {writeCached,wipeCache} from '../src/core/localCache.js';
import {readUiRecord,writeUiRecord,wipeUiRecords} from '../src/core/localUiStore.js';
import {uiAddress} from '../src/core/localUiState.js';

const identity={accountId:'settlement',deviceId:'d1',principalId:'user'};
const NEW_PROJECT={projectOnly:true};
const target={id:'e1',environment_id:'e1',deviceId:'d1',kind:'environment',name:'Platform',key:'d1/e1'};
const draftAddress=(deviceId,view='create-project')=>uiAddress({deviceId,view,kind:'draft'});
const draftValue=async(deviceId,view)=>(await readUiRecord(draftAddress(deviceId,view)))?.value;
const query=selector=>document.querySelector(selector);
const form=()=>query('#create-scrim [role="dialog"]');
const progress=()=>query('.create-workspace-progress');
const nameField=()=>query('#create-work-input');
let screen,cache,raw;

const openForm=async options=>{screen=openCreateWorkspaceWizard(options);await screen.ready;};
async function closeForm(){query('[data-create-cancel]').click();await vi.waitFor(()=>expect(form()).toBeNull());}
async function closeProgress(){query('[data-progress-action="close"]').click();await vi.waitFor(()=>expect(progress()).toBeNull());}
const sent=()=>raw.mock.calls.filter(([method])=>method==='environment.create_project');
const lastOperation=()=>sent().at(-1)[2].write.operation_id;
async function submitForm(name){
 const before=sent().length;
 expect(query('#create-project-environment').value).toBe('d1/e1');
 nameField().value=name;nameField().dispatchEvent(new Event('input'));query('[data-create-go]').click();
 await vi.waitFor(()=>expect(sent()).toHaveLength(before+1));
 await vi.waitFor(()=>expect(progress()).not.toBeNull());
 return lastOperation();
}
const settle=(operationId,frame)=>mocks.services.d1.handleFrame({type:'writes.confirmed',bridge_epoch:'epoch',operation_id:operationId,revision:2,...frame});
const succeed=operationId=>settle(operationId,{state:'succeeded',result:{project:{project_id:'made'},workspace:{id:'w1',project_id:'made'}}});
const fail=operationId=>settle(operationId,{state:'failed',effect:'unapplied',error:{code:'creation_failed',message:'no space left'}});
/** A creation this browser kept, with the state its bridge last reported. */
async function keep(name,confirm=async()=>{},extra={}){
 const operationId=`kept-${name}`;
 const draft={target,name,page:1,projectOnly:true,...extra};
 void mocks.services.d1.submit({method:'environment.create_project',params:{environment_id:'e1',name,workspace:{}},operationId,draft}).catch(()=>{});
 await vi.waitFor(()=>expect(sent().some(call=>call[2].write.operation_id===operationId)).toBe(true));
 await confirm(operationId);
 return {operationId,draft:{...draft,operationId}};
}
const dismissed=async id=>(await cache.get(id)).dismissed===true;
function expectEmptyForm(){
 expect(progress()).toBeNull();expect(form()).not.toBeNull();
 expect(nameField().value).toBe('');expect(query('[data-create-target][aria-pressed="true"]')).toBeNull();
 expect(query('[data-create-resume]')).toBeNull();expect(query('[data-folder-value]')).toBeNull();
}
beforeEach(async()=>{
 globalThis.indexedDB=new IDBFactory();globalThis.IDBKeyRange=IDBKeyRange;sessionStorage.clear();
 await wipeCache();await wipeUiRecords();await wipePendingOperations();document.body.innerHTML='';vi.clearAllMocks();
 App.devices=[{id:'d1',name:'Laptop'}];
 await writeCached({deviceId:'d1',entityId:'',kind:'environments'},[{environment_id:'e1',name:'Platform',sources:[{path:'/code/api'}],project_ids:[]}]);
 await rememberEnvironmentSupport('d1',{environments:{...flags,addedSources:true}});
 raw=vi.fn(async(method,_params,options)=>method.startsWith('writes.') ? {journal_incarnation:'journal',operations:[]}
  : {ok:true,bridge_epoch:'epoch',write:{phase:'ack',state:'accepted',revision:1,operation_id:options.write.operation_id}});
 cache=createWriteOperationCache(identity);mocks.services={d1:createWriteOperationService({...identity,cache})};
 await mocks.services.d1.bind({session:{callRaw:raw,onWriteFrame:()=>()=>{}},greeting:{bridge_epoch:'epoch',journal_incarnation:'journal',
  capabilities:['bridge.epoch','environments','environments.create'],ack_confirm_methods:['environment.create','environment.create_project','workspace.create']},active:()=>true});
});
afterEach(async()=>{if(progress())await closeProgress();await screen?.close();screen=null;await mocks.services.d1.close();mocks.services={};});

describe('a creation that succeeded',()=>{
 it('is finished with when its Done sheet is closed, and New Project opens empty',async()=>{
  await openForm(NEW_PROJECT);const id=await submitForm('ZWW');await succeed(id);
  await vi.waitFor(()=>expect(progress().textContent).toContain('Done'));
  await closeProgress();
  await vi.waitFor(async()=>{expect(await dismissed(id)).toBe(true);expect(await draftValue()).toBeUndefined();});
  await openForm(NEW_PROJECT);expectEmptyForm();
 });
 it('opens empty when it finished after its progress was closed, and creates again',async()=>{
  await openForm(NEW_PROJECT);const id=await submitForm('ZWW');await closeProgress();
  expect(await dismissed(id)).toBe(false);await succeed(id);
  await openForm(NEW_PROJECT);expectEmptyForm();expect(await dismissed(id)).toBe(true);
  expect(await submitForm('Next')).not.toBe(id);
 });
 it.each([[NEW_PROJECT,{}],[{fixedProject:false},{projectOnly:undefined}]])('clears every result kept before now for %j without mounting its sheet',async(options,extra)=>{
  const kept=[await keep('one',succeed,extra),await keep('two',succeed,extra),await keep('three',succeed,extra)];
  await writeUiRecord(draftAddress(undefined,options.projectOnly ? 'create-project':'create-workspace'),kept[1].draft);
  const seen=[];const watcher=new MutationObserver(()=>{seen.push(Boolean(progress()),nameField()?.value || '');});
  watcher.observe(document.body,{childList:true,subtree:true,attributes:true});
  await openForm(options);await Promise.resolve();watcher.disconnect();
  expectEmptyForm();expect(seen).not.toContain(true);expect(seen.filter(Boolean)).toEqual([]);
  for(const {operationId} of kept)expect(await dismissed(operationId)).toBe(true);
 });
 it('leaves a working form when a draft at another address names a cleared result',async()=>{
  const {operationId,draft}=await keep('ZWW',succeed);
  await writeUiRecord(draftAddress('d1'),draft);
  await openForm(NEW_PROJECT);expect(await dismissed(operationId)).toBe(true);await closeForm();
  await openForm({...NEW_PROJECT,deviceId:'d1'});expectEmptyForm();
  expect(await submitForm('Next')).not.toBe(operationId);
 });
 it('does not take a newer draft with it when its sheet closes',async()=>{
  await openForm(NEW_PROJECT);const id=await submitForm('ZWW');await succeed(id);
  await vi.waitFor(()=>expect(progress().textContent).toContain('Done'));
  await writeUiRecord(draftAddress(),{target,name:'Newer',page:1,projectOnly:true,operationId:null});
  await closeProgress();await vi.waitFor(async()=>expect(await dismissed(id)).toBe(true));
  await openForm(NEW_PROJECT);expect(nameField().value).toBe('Newer');
 });
});

describe('a creation that is not finished with',()=>{
 it('is still offered while it runs, ahead of a newer one that succeeded',async()=>{
  const running=await keep('Running');const done=await keep('Done already',succeed);
  await openForm(NEW_PROJECT);
  expect(nameField().value).toBe('Running');expect(query('[data-create-resume]')).not.toBeNull();
  expect(await dismissed(running.operationId)).toBe(false);expect(await dismissed(done.operationId)).toBe(true);
 });
 it('is still offered with its recovery actions after it failed and was closed',async()=>{
  await openForm(NEW_PROJECT);const id=await submitForm('Broken');await fail(id);
  await vi.waitFor(()=>expect(progress().textContent).toContain('no space left'));await closeProgress();
  await openForm(NEW_PROJECT);
  expect(progress().textContent).toContain('no space left');await vi.waitFor(()=>expect(query('[data-progress-action="back"]')).not.toBeNull());
  expect(await dismissed(id)).toBe(false);
 });
 it.each(['result_expired','outcome_unknown'])('is still offered when its state is %s',async state=>{
  const {operationId}=await keep('Unsure',id=>cache.update(id,row=>({...row,state})));
  await openForm(NEW_PROJECT);
  if(state==='result_expired')expect(progress()).not.toBeNull();else expect(query('[data-create-resume]')).not.toBeNull();
  expect(await dismissed(operationId)).toBe(false);
 });
 it('keeps an unfinished draft, and one whose attempt this browser cannot find',async()=>{
  await writeUiRecord(draftAddress(),{target,name:'Half typed',page:1,projectOnly:true,operationId:null});
  await openForm(NEW_PROJECT);expect(nameField().value).toBe('Half typed');await closeForm();
  for(const deviceId of ['d1','offline-device']) {
   const draft={target:{...target,deviceId},name:'Not loaded',page:1,projectOnly:true,operationId:'unseen'};
   await writeUiRecord(draftAddress(),draft);
   await openForm(NEW_PROJECT);expect(query('[data-create-resume]')).not.toBeNull();await closeForm();
   expect(await draftValue()).toMatchObject({name:'Not loaded',operationId:'unseen'});
  }
 });
});
