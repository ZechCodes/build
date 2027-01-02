// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
vi.mock('../src/core/changeEvents.js',()=>({bridgeCapabilities:()=>({environments:{}})}));
const mocked=vi.hoisted(()=>({service:{submit:vi.fn(),get:vi.fn(),list:vi.fn(),dismiss:vi.fn(),subscribe:vi.fn(()=>()=>{})},call:vi.fn()}));
vi.mock('../src/core/writeOperationRuntime.js',()=>({deviceWriteOperations:()=>mocked.service}));
vi.mock('../src/core/inboxDevices.js',()=>({deviceCall:()=>mocked.call}));
const {submitCreateWorkspace,createLegacyWorkspace,cacheCreatedWorkspace,readCreateWorkspaceTargets,consumeCreateWorkspaceAttempt}=await import('../src/core/createWorkspaceTargets.js');
const {readCached,writeCached,wipeCache}=await import('../src/core/localCache.js');
const {App}=await import('../src/appState.js');
beforeEach(async()=>{globalThis.indexedDB ||= new IDBFactory();globalThis.IDBKeyRange=IDBKeyRange;await wipeCache();vi.clearAllMocks();App.devices=[{id:'d1',name:'Laptop'}];mocked.service.list.mockResolvedValue([]);mocked.service.submit.mockResolvedValue({});});
it('sends one environment command with a frame operation id, and same-id retries retain it',()=>{
 const input={target:{kind:'environment',id:'e1',deviceId:'d1'},name:'Release',isolation:'rift',operationId:'one'};
 const first=submitCreateWorkspace(input);submitCreateWorkspace(input);
 expect(first.operationId).toBe('one');expect(mocked.service.submit).toHaveBeenCalledTimes(2);
 for(const [request] of mocked.service.submit.mock.calls){expect(request).toMatchObject({operationId:'one',method:'environment.create_project',params:{environment_id:'e1',name:'Release',workspace:{name:'Release',isolation:'rift'}}});expect(request.params).not.toHaveProperty('operation_id');}
});
it('terminal workspace retry stays bound to landed project and names the predecessor',()=>{
 submitCreateWorkspace({target:{kind:'project',id:'p1',deviceId:'d1'},name:'',continues:'prior',operationId:'next'});
 expect(mocked.service.submit).toHaveBeenCalledWith(expect.objectContaining({operationId:'next',method:'workspace.create',params:{project_id:'p1',continues:'prior'}}));
});
it.each(['  ','../feature: *?🦊','a'.repeat(500)])('preserves nonblank legacy names and omits blank ones %j',async name=>{
 mocked.call.mockResolvedValue({id:'w1',project_id:'p1',status:'ready'});
 await createLegacyWorkspace({target:{id:'p1',deviceId:'d1'},name,isolation:''});expect(mocked.call).toHaveBeenCalledWith('workspace.create',{project_id:'p1',...(name.trim() ? {name}:{})});
 expect((await readCached({deviceId:'d1',entityId:'',kind:'workspaces'})).value[0].id).toBe('w1');
});
it('refuses a failed workspace result with its directory error',async()=>{
 mocked.call.mockResolvedValue({id:'w1',status:'failed',directories:[{error:'could not copy files'}]});
 await expect(createLegacyWorkspace({target:{id:'p1',deviceId:'d1'}})).rejects.toThrow('could not copy files');
});
it('upserts only the created workspace and retains other cached rows',async()=>{
 await writeCached({deviceId:'d1',entityId:'',kind:'workspaces'},[{id:'other',project_id:'p1'}]);await cacheCreatedWorkspace('d1',{workspace:{workspace_id:'w1',project_id:'p1'}});
 expect((await readCached({deviceId:'d1',entityId:'',kind:'workspaces'})).value.map(x=>x.id)).toEqual(['other','w1']);
});
it('reads the persisted project list for the account devices',async()=>{
 await writeCached({deviceId:'d1',entityId:'',kind:'projects'},[{project_id:'p1',name:'Payments'}]);
 expect((await readCreateWorkspaceTargets()).projects).toMatchObject([{id:'p1',deviceId:'d1',name:'Payments'}]);
});

it('waits for persisted intent before publishing its progress identity',async()=>{
 let announce;mocked.service.subscribe.mockImplementation(listener=>{announce=listener;return ()=>{};});
 mocked.service.get.mockResolvedValue(undefined);mocked.service.submit.mockReturnValue(new Promise(()=>{}));
 const attempt=submitCreateWorkspace({target:{kind:'project',id:'p1',deviceId:'d1'},operationId:'durable'});
 let ready=false;attempt.ready.then(()=>{ready=true;});await Promise.resolve();expect(ready).toBe(false);
 announce([{operationId:'durable',state:'queued'}]);await expect(attempt.ready).resolves.toMatchObject({operationId:'durable',state:'queued'});
});
it('recovers active creation attempts from the durable cache for a fresh wizard',async()=>{
 const pending={operationId:'active',state:'accepted',request:{method:'workspace.create',params:{project_id:'p1'}},draft:{target:{id:'p1',kind:'project',deviceId:'d1'},name:'Retained'}};
 mocked.service.list.mockResolvedValue([pending,{...pending,operationId:'old',state:'succeeded'}]);
 expect((await readCreateWorkspaceTargets()).attempts).toEqual([pending,{...pending,operationId:'old',state:'succeeded'}]);
});

it.each(['succeeded','failed'])('reports kept terminal %s attempts until they are dismissed',async state=>{
 const attempt={operationId:'finished',state,effect:'partial',request:{method:'environment.create_project'},draft:{target:{id:'e',kind:'environment',deviceId:'d1'},name:'Work'}};
 mocked.service.list.mockResolvedValue([attempt,{...attempt,operationId:'consumed',dismissed:true}]);
 expect((await readCreateWorkspaceTargets()).attempts).toEqual([attempt]);
 mocked.service.get.mockResolvedValue(attempt);await consumeCreateWorkspaceAttempt('d1','finished');expect(mocked.service.dismiss).toHaveBeenCalledWith('finished');
});
it('sends a new environment, project, workspace and added sources as one retained command',()=>{
 const source={kind:'remote',remote:'https://github.com/org/api.git',name:'api',base_branch:'main'};
 submitCreateWorkspace({target:{kind:'new-environment',deviceId:'d1'},environmentDraft:{name:'Sources',sources:[source],isolation:'worktree'},name:'Ship',addedSources:[{...source,remote:'https://github.com/org/extra.git',name:'extra'}],isolation:'rift',operationId:'one'});
 expect(mocked.service.submit).toHaveBeenCalledTimes(1);
 expect(mocked.service.submit).toHaveBeenCalledWith(expect.objectContaining({operationId:'one',method:'environment.create',params:{name:'Sources',sources:[{remote:source.remote,name:'api',base_branch:'main'}],isolation:'worktree',project:{name:'Ship',workspace:{name:'Ship',isolation:'rift'},added_sources:[{remote:'https://github.com/org/extra.git',name:'extra',base_branch:'main'}]}}}));
});

it('uses a derived environment label when its optional configuration name is blank',()=>{
 const source={kind:'remote',remote:'https://github.com/org/api.git',name:'api',base_branch:''};
 submitCreateWorkspace({target:{kind:'new-environment',deviceId:'d1',name:'api'},environmentDraft:{name:'  ',sources:[source],isolation:''},name:'api',operationId:'blank'});
 expect(mocked.service.submit.mock.calls[0][0]).toMatchObject({params:{name:'api',project:{name:'api',workspace:{name:'api'}}}});
});

it('passes the separately derived project name through environment creation',()=>{
 submitCreateWorkspace({target:{kind:'environment',id:'e1',deviceId:'d1',name:'Platform'},name:'',projectName:'Platform 2'});
 expect(mocked.service.submit.mock.calls[0][0].params.name).toBe('Platform 2');
});
it('a blank name on an environment target sends no workspace name',()=>{
 for(const kind of ['environment','new-environment']){
  const source={kind:'path',path:'/source',name:'Source',base_branch:''};
  submitCreateWorkspace({target:{kind,id:'e1',deviceId:'d1',name:'Platform'},name:'',projectName:'Platform 2',environmentDraft:{name:'Platform',sources:[source]}});
  const request=mocked.service.submit.mock.calls.at(-1)[0];
  const project=kind==='environment' ? request.params:request.params.project;
  expect(project.workspace.name).toBeUndefined();
 }
});

it.each(['','  '])('omits a blank existing-project workspace name %j',name=>{
 submitCreateWorkspace({target:{kind:'project',id:'p1',deviceId:'d1'},name,isolation:'worktree'});
 expect(mocked.service.submit.mock.calls[0][0].params).toEqual({project_id:'p1',isolation:'worktree'});
});

it('omits workspace options on both project-only commands and keeps the environment isolation',()=>{
 const source={kind:'path',path:'/source',name:'Source',base_branch:''};
 const input={projectOnly:true,withoutWorkspace:true,name:'Release',isolation:'rift',addedSources:[source]};
 submitCreateWorkspace({...input,target:{kind:'environment',id:'e1',deviceId:'d1'},continues:'prior'});
 submitCreateWorkspace({...input,target:{kind:'new-environment',deviceId:'d1'},environmentDraft:{name:'App',sources:[{...source,path:'/app',name:'App'}],isolation:'worktree'}});
 const project={name:'Release',added_sources:[{path:'/source',name:'Source'}]};
 expect(mocked.service.submit.mock.calls.map(([row])=>row.params)).toEqual([
  {environment_id:'e1',...project,continues:'prior'},
  {name:'App',sources:[{path:'/app',name:'App'}],isolation:'worktree',project},
 ]);
});

it.each([true,false])('sends the project agent choice alongside the optional workspace (withoutWorkspace=%s)',withoutWorkspace=>{
 const projectAgent={provider:'codex_app_server',model:'gpt-6',effort:'high'};
 const input={name:'Release',createProjectAgent:true,projectAgent,withoutWorkspace};
 for(const kind of ['environment','new-environment']){
  submitCreateWorkspace({...input,target:{kind,deviceId:'d1',id:'e1'},environmentDraft:{name:'Platform',sources:[]}});
  const {params}=mocked.service.submit.mock.calls.at(-1)[0];
  expect(params.project || params).toEqual({name:'Release',project_agent:projectAgent,
   ...(kind==='environment'?{environment_id:'e1'}:{}),...(withoutWorkspace?{}:{workspace:{name:'Release'}})});
 }
});

it('sends space membership on both forms of project creation and hides other targets', async () => {
 const spaces = await import('../src/core/spaces.js');
 vi.spyOn(spaces,'supportsSpaces').mockReturnValue(true);
 vi.spyOn(spaces,'readSpaces').mockReturnValue({openId:'team', spaces:[{id:'default'},{id:'team'}]});
 try {
   await writeCached({deviceId:'d1',entityId:'',kind:'projects'},[{id:'p1',name:'Private'},{id:'p2',space_id:'team'}]);
   await writeCached({deviceId:'d1',entityId:'',kind:'workspaces'},[{id:'w1',project_id:'p1'},{id:'w2',project_id:'p2'}]);
   const snapshot=await readCreateWorkspaceTargets();
   expect(snapshot.projects.map(p=>p.id)).toEqual(['p2']);
   expect(snapshot.workspaces.map(w=>w.id)).toEqual(['w2']);
   for (const kind of ['environment','new-environment']) {
     submitCreateWorkspace({target:{kind,deviceId:'d1',id:'env'},name:'Next',environmentDraft:{name:'Env',sources:[]}});
     const {params}=mocked.service.submit.mock.calls.at(-1)[0];
     expect(params.project || params).toMatchObject({space_id:'team'});
   }
 } finally { vi.restoreAllMocks(); }
});
