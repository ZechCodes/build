import { projectVisible, spaceDraftKey, spaceStillCurrent } from "./spaceView.js";
import { closeFolderBrowser, folderDraftError, wireFolderDrafts } from './createWorkspaceFolders.js';
import { initialEnvironmentDraft, draftEnvironmentTarget, environmentDraftError, wireEnvironmentDraft, refusalDraftPage } from './createWorkspaceEnvironmentDraft.js';
import { creationSupportForMethod, creationMethodForTarget } from './writeOperationProgress.js';
import { environmentWizardSupported } from './environmentSupport.js';
import { createdProjectRoute } from './createdProjectConversation.js';
import { mountProjectAgentPicker, projectAgentParams, newProjectAgent } from './projectAgentPicker.js';
import { projectAgentChoiceOf, loadProjectAgentSetting } from './projectAgentSetting.js';
import { deviceCatalog, deviceCall } from './inboxDevices.js';
import { go } from '../app.js';
import { messageOf } from './text.js';
import { openModal } from './modal.js';
import { patchCreateWorkspaceForm } from './createWorkspaceFormPatch.js';
import { branchNamePreview } from './toolbarModel.js';
import { uiAddress, watchUiState, updateUiState } from './localUiState.js';
import { readCreationOpening, finishCreation, deleteCreationDraft as deleteDraft } from './createWorkspaceSettlement.js';
import { createWorkspaceWizardBodyHtml, createWorkspaceWizardHtml, wireWizardAdvanced, workspaceSourcesHtml, targetText, wizardTargets } from './createWorkspaceWizardRender.js';
export { createWorkspaceWizardBodyHtml, createWorkspaceWizardHtml, createWorkspaceTargetSummaryHtml, wireWizardAdvanced } from './createWorkspaceWizardRender.js';
import { optionalProjectName, createWorkspaceWizardModel } from './createWorkspaceWizardModel.js';
import { openCreateWorkspaceProgress } from './createWorkspaceProgress.js';
import { openCreateWorkspaceLegacy } from './createWorkspaceLegacy.js';
import { readCreateWorkspaceTargets, followCreateWorkspaceTargets, submitCreateWorkspace,
  createLegacyWorkspace, recoverProjectAgent, cacheCreatedResources, createdWorkspaceRoute, discardCreatedProject, discardCreatedEnvironment, consumeCreateWorkspaceAttempt } from './createWorkspaceTargets.js';
export { createWorkspaceWizardModel } from './createWorkspaceWizardModel.js';
const draftOf = state => ({
  target:state.target,page:state.page,name:state.name,isolation:state.isolation,operationId:state.operationId,
  continues:state.continues,landed:state.landed,environmentDraft:state.environmentDraft,addedSources:state.addedSources,
  withoutWorkspace:state.withoutWorkspace,createProjectAgent:state.createProjectAgent,
  agentSelection:state.agentSelection,projectAgent:state.projectAgent,
  advancedExpanded:state.advancedExpanded,...(state.projectOnly ? {projectOnly:true}:{}),
});
function trapTab(event,body) {
  const controls=[...body.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary')].filter(el=>!el.closest('[hidden]') && (!el.closest('details:not([open])') || el.tagName==='SUMMARY')).sort((a,b)=>a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING ? -1:1);
  const edge=event.shiftKey ? controls[0]:controls.at(-1);
  if(document.activeElement !== edge) return;
  event.preventDefault();(event.shiftKey ? controls.at(-1):controls[0])?.focus();
}
function pickerKey(event,body) {
  if(event.key === '/' && !event.target.closest('input,textarea,select,[contenteditable]')) {event.preventDefault();body.querySelector('#create-workspace-search')?.focus();return;}
  const direction={ArrowDown:1,ArrowUp:-1}[event.key];
  if(!direction || event.target.closest('input,textarea,select,[contenteditable],.create-error,.create-resume')) return;
  const rows=[...body.querySelectorAll('[data-create-target], [data-create-new-environment]')];
  if(!rows.length) return;
  event.preventDefault();const at=rows.indexOf(document.activeElement);rows[(at+direction+rows.length)%rows.length].focus();
}
function wizardMenuOpen(body) {
  if(body.querySelector('[data-project-agent-picker] [aria-expanded="true"]'))return true;
  // Chromium dispatches Escape to the document before dismissing a base-select.
  return globalThis.CSS?.supports?.('selector(select:open)') && body.querySelector('.create-project-form select:open');
}
function initialFocusSelector(state,name=false) {
  if(state.page===2)return '#create-environment-device, [data-folder-add]';
  if(state.projectOnly && !name)return '#create-project-environment';
  return state.presetTarget || name ? '#create-work-input':'#create-workspace-search';
}
function deviceSupportsWizard(snapshot,deviceId) {
  const features=snapshot.features?.[deviceId];
  return features ? environmentWizardSupported(features):snapshot.support?.[deviceId] === true;
}
function targetSupportsDurableCreation(snapshot,target) {
  const flags=snapshot.features?.[target.deviceId] || {createProject:snapshot.support?.[target.deviceId] === true};
  return creationSupportForMethod(flags,creationMethodForTarget(target));
}
function canChooseProjectAgent(snapshot,target) {
  return target && target.kind !== 'project' && snapshot.features?.[target.deviceId]?.projectOnly === true;
}
function supportsWorkspaceWizard(snapshot,options) {
  if(options.deviceId)return deviceSupportsWizard(snapshot,options.deviceId);
  const ids=new Set([...Object.keys(snapshot.support || {}),...Object.keys(snapshot.features || {})]);
  return [...ids].some(id=>deviceSupportsWizard(snapshot,id));
}
function attemptMatchesIntent({draft},options) {
  if(Boolean(draft.projectOnly)!==Boolean(options.projectOnly))return false;
  if(options.projectOnly)return !options.deviceId || draft.target.deviceId===options.deviceId;
  const fixedProject=options.fixedProject ?? Boolean(options.projectId);
  return !fixedProject || draft.target.id===options.projectId && draft.target.deviceId===options.deviceId;
}
function retainedCreationAttempts(snapshot,options) {
  return (snapshot.attempts || []).filter(row=>attemptMatchesIntent(row,options))
    .sort((left,right)=>(right.localOrder ?? right.createdAt ?? 0)-(left.localOrder ?? left.createdAt ?? 0));
}
const wizardDraftAddress=options=>uiAddress({deviceId:options.deviceId,entityId:options.projectId || options.environmentId,
  view:options.projectOnly ? 'create-project':'create-workspace',kind:'draft',sub:spaceDraftKey()});
function openLegacySurface(options,savedDraft) {
  const address=wizardDraftAddress(options);
  const target=!options.projectId && savedDraft?.target?.kind === 'project' ? savedDraft.target:null;
  return openCreateWorkspaceLegacy({...options,...(target ? {projectId:target.id,deviceId:target.deviceId,projectName:target.name}:{}),
    name:savedDraft?.name || '',isolation:savedDraft?.isolation || '',onClose:()=>{void deleteDraft(address);}});
}
function draftVisible(draft) {
  const target = draft?.target;
  return target?.kind !== "project" || projectVisible(target.deviceId, target.id);
}
function openCreationSurface(options,snapshot,savedDraft) {
  if (!draftVisible(savedDraft)) savedDraft = null;
  if(supportsWorkspaceWizard(snapshot,options))return mountCreateWorkspaceWizard(options,snapshot,null,savedDraft);
  const [attempt]=retainedCreationAttempts(snapshot,options);
  if(attempt)return mountCreateWorkspaceWizard(options,snapshot,attempt);
  if(options.projectOnly)return options.onUnsupported?.();
  return options.fromShortcut ? null : openLegacySurface(options,savedDraft?.continues ? savedDraft:undefined);
}
export function openCreateWorkspaceWizard(options = {}) {
  const current=spaceStillCurrent();
  let screen=null,closed=false;
  const ready=readCreationOpening(wizardDraftAddress(options)).then(async({snapshot,savedDraft})=>{
    if(closed || !current())return;
    screen=openCreationSurface(options,snapshot,savedDraft);
    await screen?.ready;
  });
  return {ready,
    close:()=>{closed=true;return screen?.close?.();},
    detach:()=>{closed=true;return (screen?.detach || screen?.close)?.();},
    flushDraft:()=>ready.then(()=>screen?.flushDraft?.()),
  };
}
function mountCreateWorkspaceWizard(options,initialSnapshot,recoveryAttempt=null,savedDraft=null) {
  const current=spaceStillCurrent();
  const navigate=(...args)=>current() && (options.navigate || go)(...args);
  const fixedProject=options.fixedProject ?? Boolean(options.projectId);
  let snapshot=initialSnapshot;
  const initial=createWorkspaceWizardModel({...snapshot,...options,fixedProject});
  const state={...initial,query:'',name:'',isolation:'',error:options.error || '',busy:false,operationId:null,fixedProject,
    environmentDraft:initialEnvironmentDraft(options,initial),addedSources:[],advancedExpanded:options.advancedExpanded === true,folderReferences:snapshot};
  state.presetTarget=Boolean(initial.target);
  if(savedDraft)Object.assign(state,savedDraft);
  state.target ||= initial.target;
  if(state.page===3)state.page=1;
  updateAdvanced();
  const opener=options.opener || document.activeElement;
  const address=wizardDraftAddress(options);
  if(recoveryAttempt)return recoverProgress(recoveryAttempt);
  let legacyScreen=null;
  let detached=false,submitting=false,readGeneration=0;
  let draft,stop=()=>{},askedCatalogDevice;
  const modal=openModal({dialogHtml:createWorkspaceWizardHtml(state),scrimId:'create-scrim',fitKeyboard:true,
    isCovered:()=>wizardMenuOpen(modal.body),canDismiss:()=>!state.busy,onClose:cancelled,initialFocus:initialFocusSelector(state)});
  modal.body.setAttribute('aria-labelledby','create-workspace-title');
  modal.body.dataset.createPage=String(state.page);
  draft=watchUiState(address,restoreDraft,{active:()=>!detached});
  stop=followCreateWorkspaceTargets(()=>{void refresh();});
  wire();
  const ready=draft.ready.then(async()=>{await recoverAttempt();if(!detached)focusPage();});
  return {ready,close:()=>legacyScreen ? legacyScreen.close():cancel(),
    detach:()=>legacyScreen ? legacyScreen.detach():detach(),flushDraft:()=>draft.flush()};

  function applyAttempt({draft,operationId}) {
    // Drafts from before the agent picker always requested a workspace.
    Object.assign(state,draft,{operationId,page:1,withoutWorkspace:draft.withoutWorkspace === true,
      createProjectAgent:draft.createProjectAgent === true});
  }
  function recoverProgress(attempt) {
    applyAttempt(attempt);
    let progress=null,closed=false;
    const ready=updateUiState(address,()=>draftOf(state)).then(async()=>{
      if(closed)return;
      progress=openProgress(attempt.operationId);await progress.ready;
    });
    const close=()=>{closed=true;return progress?.close();};
    return {ready,close,detach:close};
  }

  async function recoverAttempt() {
    if(detached)return;
    const latest=retainedCreationAttempts(snapshot,options);
    const attempt=state.operationId ? latest.find(row=>row.operationId===state.operationId):latest[0];
    if(!attempt)return;
    applyAttempt(attempt);updateModel();paint();
    await draft.write(draftOf(state));
    if(['failed','result_expired'].includes(attempt.state))await showProgress(attempt.operationId);
  }
  function restoreDraft(value) {
    if(!value || detached || submitting || !draftVisible(value)) return;
    const current=draftOf(state);
    const changes=Object.fromEntries(Object.entries(value).filter(([key,next])=>JSON.stringify(next)!==JSON.stringify(current[key])));
    if(!Object.keys(changes).length)return;
    // The folder chooser holds the source it opened for. Copying an equivalent
    // source list on draft readback would close it during an unrelated edit.
    const environmentDraft=changes.environmentDraft;
    if(environmentDraft && JSON.stringify(environmentDraft.sources)===JSON.stringify(current.environmentDraft.sources)) {
      environmentDraft.sources=current.environmentDraft.sources;
    }
    Object.assign(state,changes);if(state.page===3)state.page=1;updateModel();paint();
  }
  function save() {syncEnvironmentTarget();void draft.write(draftOf(state));}
  function dispose() {if(detached)return;detached=true;closeFolderBrowser(modal.body);stop();draft.dispose();}
  async function detach() {await draft.flush();dispose();await modal.close();}
  async function cancelled() {
    if(detached) return;
    await draft.flush();dispose();if(current() && !state.operationId)await deleteDraft(address);opener?.focus();
  }
  async function cancel() {
    if(state.busy) return;
    await cancelled();await modal.close();
  }
  async function refresh() {
    const requested=++readGeneration;
    const next=await readCreateWorkspaceTargets();
    if(detached || requested !== readGeneration) return;
    snapshot=next;updateModel();paint();
  }
  function updateModel() {
    const model=createWorkspaceWizardModel({...snapshot,...options,fixedProject,query:state.query});
    state.sections=model.sections;state.emptyText=model.emptyText;state.legacyNote=model.legacyNote;state.newEnvironmentDevices=model.newEnvironmentDevices;state.folderReferences=snapshot;
    if(!state.target && model.target){state.target=model.target;if(!state.projectOnly)state.page=1;}
    if(state.target) refreshTarget(model);
    updateAdvanced();
  }
  function syncEnvironmentTarget() {
    state.draftTarget=draftEnvironmentTarget(state.environmentDraft,snapshot.devices);
    if(state.target?.kind==='new-environment'){
      changeAddedDevice(state.draftTarget.deviceId);state.target=state.draftTarget;
    }
    if(!state.environmentDraft.sources.length && state.target?.kind!=='new-environment')state.draftTarget=null;
  }
  function updateCreationMode() {
    // Only the unsubmitted form follows the cached offer. Recovery must use
    // the original intent even when a different greeting has arrived.
    if(state.operationId || state.busy)return;
    const target=state.target;
    state.createProjectAgent=!!canChooseProjectAgent(snapshot,target);
    state.agentOffline=state.projectOnly && snapshot.devices?.some(device=>device.id===target?.deviceId && device.status==='offline');
    state.withoutWorkspace=state.projectOnly && (!target || state.createProjectAgent);
    if(state.agentSelection?.deviceId !== target?.deviceId)state.agentSelection=null;
  }
  function missingEnvironment() {
    const target=state.target;
    return state.projectOnly && target?.kind==='environment' && !state.operationId && !state.busy
      && !state.sections.some(section=>section.targets.some(row=>row.key===target.key));
  }
  function updateAdvanced() {
    syncEnvironmentTarget();
    updateCreationMode();
    state.missingEnvironment=missingEnvironment();
    state.agentIssue=state.projectOnly && state.createProjectAgent ? agentPickerOptions().issue : "";
    state.showAdvanced=state.target?.kind !== 'project' && snapshot.features?.[state.target?.deviceId]?.addedSources === true;
  }
  function refreshTarget(model) {
    const targets=model.sections.flatMap(section=>section.targets);
    state.target=targets.find(target=>target.kind===state.target.kind && target.key===state.target.key) || state.target;
  }
  function focusPage(shortcut=false) {
    const selector=initialFocusSelector(state,shortcut);
    modal.body.querySelector(selector)?.focus();
  }
  function paint() {
    if(detached) return;
    const body=modal.body;
    const page=String(state.page);
    if(body.dataset.createPage===page) {
      const targetButton=document.activeElement?.closest('[data-create-target]');
      patchCreateWorkspaceForm(body,createWorkspaceWizardBodyHtml(state));
      if(targetButton && !targetButton.isConnected)body.querySelector('#create-workspace-search')?.focus({preventScroll:true});
    } else {
      const scrollTop=body.querySelector('[data-create-scroll]').scrollTop;
      state.pageTransition=true;
      body.dataset.createPage=page;
      body.innerHTML=createWorkspaceWizardBodyHtml(state);
      body.querySelector('[data-create-scroll]').scrollTop=scrollTop;
    }
    wire();
  }
  function changeAddedDevice(deviceId) {
    if(!state.target || state.target.deviceId===deviceId)return;
    state.addedSources.forEach(source=>{if(source.kind==='path')source.path='';});
  }
  function selectTarget(target) {
    if(target.kind==='new-environment' && !validEnvironmentDraft())return;
    if(!targetSupportsDurableCreation(snapshot,target)){
      if(target.kind==='project')void handoffLegacy(target);
      else {state.error='This device needs an update to create a project in this environment.';paint();}
      return;
    }
    changeAddedDevice(target.deviceId);state.target=target;state.page=1;state.error='';updateAdvanced();save();paint();
  }
  async function handoffLegacy(target) {
    await cancel();
    legacyScreen=openCreateWorkspaceLegacy({projectId:target.id,deviceId:target.deviceId,projectName:target.name,navigate:options.navigate || go});
  }
  function wire() {
    const body=modal.body;
    body.onkeydown=event=>{
      if(event.key==='Tab')trapTab(event,body);
      if(state.page===1)pickerKey(event,body);
      if(event.key==='Enter' && event.target.id==='create-work-input'){event.preventDefault();void submit();}
      if(event.key==='Enter' && event.target.hasAttribute('data-create-target')){event.preventDefault();event.target.click();}
    };
    wirePicker();wireName();wireActions();wireFolders();wireProjectAgent();
  }
  function agentPickerOptions() {
    const deviceId=state.target.deviceId;
    const {catalog,settings}=snapshot.agentOptions?.[deviceId] || {};
    const defaultChoice=projectAgentChoiceOf(settings);
    const choice=state.agentSelection?.choice || defaultChoice;
    if(!state.projectOnly)return {deviceId,catalog,defaultChoice,choice};
    return {deviceId,catalog,defaultChoice,projectOnly:true,...newProjectAgent(catalog,choice,defaultChoice)};
  }
  function wireProjectAgent() {
    const host=modal.body.querySelector('[data-project-agent-picker]');
    if(!host)return;
    const options=agentPickerOptions();
    if(options.deviceId !== askedCatalogDevice){
      askedCatalogDevice=options.deviceId;
      void deviceCatalog(options.deviceId).catch(()=>{});
      if(!state.operationId && !snapshot.agentOptions?.[options.deviceId]?.settings){
        void loadProjectAgentSetting(options.deviceId,deviceCall(options.deviceId),modal.body).catch(()=>{});
      }
    }
    mountProjectAgentPicker(host,{...options,disabled:state.busy || !!state.operationId,onChange:choice=>{
      state.agentSelection={deviceId:options.deviceId,choice};
      if(state.projectOnly){state.error='';updateAdvanced();paint();}
      save();
    }});
  }
  function selectedProjectAgent() {
    if(!state.createProjectAgent)return undefined;
    const {catalog,choice,defaultChoice,params}=agentPickerOptions();
    if(state.projectOnly)return params;
    return projectAgentParams(catalog,choice,defaultChoice);
  }
  function wireActions() {
    modal.body.querySelector('[data-create-cancel]').onclick=()=>{void cancel();};
    const back=modal.body.querySelector('[data-create-back]');if(back)back.onclick=()=>{state.page=1;updateModel();save();paint();focusPage();};
    const next=modal.body.querySelector('[data-create-next]');if(next)next.onclick=nextPage;
    const create=modal.body.querySelector('[data-create-go]');if(create)create.onclick=()=>{void submit();};
    const resume=modal.body.querySelector('[data-create-resume]');if(resume)resume.onclick=()=>{void showProgress(state.operationId);};
  }
  function wireFolders() {
    const fail=error=>{state.error=error;paint();};
    if(state.page===2) {wireEnvironmentDraft(modal.body,state,{save,paint,fail});return;}
    const advanced=modal.body.querySelector('[data-create-advanced]');
    if(!advanced && !state.projectOnly)return closeFolderBrowser(modal.body);
    wireWizardAdvanced(modal.body,expanded=>{state.advancedExpanded=expanded;save();},state.busy);
    if(!state.target || !state.showAdvanced)return closeFolderBrowser(modal.body);
    wireFolderDrafts(modal.body,{sources:state.addedSources,deviceId:state.target.deviceId,changed:()=>{save();if(!state.projectOnly)modal.body.querySelector('.create-sources').innerHTML=workspaceSourcesHtml(state);},repaint:paint,fail});
  }
  function nextPage() {
    if(!validEnvironmentDraft())return;
    changeAddedDevice(state.environmentDraft.deviceId);state.target=draftEnvironmentTarget(state.environmentDraft,snapshot.devices);state.draftTarget=state.target;state.page=1;updateAdvanced();save();paint();focusPage(true);
  }
  function wirePicker() {
    const targets=wizardTargets(state).flatMap(section=>section.targets);
    modal.body.querySelectorAll('[data-create-target]').forEach(button=>{button.onclick=()=>selectTarget(targets[Number(button.dataset.createTarget)]);});
    const fresh=modal.body.querySelector('[data-create-new-environment]');
    const openEnvironment=()=>{state.page=2;state.error='';save();paint();focusPage();};
    if(fresh)fresh.onclick=openEnvironment;
    const edit=modal.body.querySelector('[data-create-edit]');if(edit)edit.onclick=openEnvironment;
    const menu=modal.body.querySelector('#create-project-environment');
    if(menu){
      menu.value=state.target?.key || '';
      menu.onchange=()=>{
        if(menu.value==='new')return openEnvironment();
        selectTarget(targets.find(row=>row.key===menu.value));
      };
    }
    const search=modal.body.querySelector('#create-workspace-search');
    if(search)search.oninput=()=>{state.query=search.value;updateModel();paint();};
  }
  function wireName() {
    const input=modal.body.querySelector('#create-work-input');
    if(input)input.oninput=()=>{
      state.name=input.value;
      const preview=modal.body.querySelector('[data-branch-preview]');
      if(preview)preview.textContent=branchNamePreview(state.name);
      save();
    };
    const isolation=modal.body.querySelector('#create-work-isolation');if(isolation)isolation.onchange=()=>{state.isolation=isolation.value;save();};
  }
  function validEnvironmentDraft() {
    state.error=environmentDraftError(state.environmentDraft);
    if(!state.error)return true;
    state.page=2;save();paint();focusPage();return false;
  }
  function validSubmission() {
    syncEnvironmentTarget();
    if(state.target.kind==='new-environment' && !validEnvironmentDraft())return false;
    if(state.agentIssue){
      modal.body.querySelector('.project-agent-picker-trigger')?.focus();
      return false;
    }
    const error=state.showAdvanced ? folderDraftError(state.addedSources):'';
    if(!error)return true;
    state.error=error;state.advancedExpanded=true;paint();return false;
  }
  async function submitTarget() {
    if(!current())return;
    if(!targetSupportsDurableCreation(snapshot,state.target)) await submitLegacy();
    else await submitDurable();
  }
  async function submit() {
    if(submitting || state.operationId) return;
    if(!state.target || state.missingEnvironment){
      state.error=state.projectOnly ? 'Choose an environment.' : 'Choose a project or environment.';
      paint();focusPage();return;
    }
    if(!validSubmission())return;
    submitting=true;state.busy=true;state.error='';paint();
    try {
      state.projectAgent=selectedProjectAgent();
      await draft.write(draftOf(state));
      await submitTarget();
    }catch(error){if(!detached){state.busy=false;state.error=messageOf(error);refusalPage(error);save();paint();}}
    finally{submitting=false;}
  }
  async function submitLegacy() {
    if(state.target.kind !== 'project') throw new Error('This device needs an update to create environments here');
    const route=await createLegacyWorkspace({target:state.target,name:state.name,isolation:state.isolation});
    await deleteDraft(address);dispose();await modal.close();navigate(route);
  }
  async function submitDurable(continues=state.continues) {
    const submitted=draftOf(state);
    if(state.projectOnly && !state.showAdvanced)submitted.addedSources=[];
    const attempt=submitCreateWorkspace({...submitted,projectName:optionalProjectName(state,snapshot),continues,draft:submitted});
    await attempt.ready;
    state.operationId=attempt.operationId;state.busy=false;
    await draft.write(draftOf(state));
    const screen=await showProgress(attempt.operationId);
    void attempt.completion.catch(async error=>{
      if(await attempt.get())return;
      await screen.close();await returnToWizard(error);
    });
  }
  function refusalPage(error) {
    state.page=refusalDraftPage(state.target,error);
    state.advancedExpanded=state.page===1;
  }
  async function returnToWizard(error='',continues=state.operationId) {
    state.error=messageOf(error);refusalPage(error);
    await updateUiState(address,held=>({...held,...draftOf(state),operationId:null,continues}));
    if(continues)await consumeCreateWorkspaceAttempt(state.target.deviceId,continues);
    if(!current())return;
    const next=openCreateWorkspaceWizard({...options,error:state.error});await next.ready;
  }
  function landedProjectTarget(project) {
    const deviceId=state.target.deviceId;
    const id=project.project_id || project.id;
    const projects=[...(snapshot.projects || []).filter(row=>row.deviceId !== deviceId || row.id !== id),{...project,id,deviceId}];
    return createWorkspaceWizardModel({...snapshot,projects,projectId:id,deviceId,fixedProject:true}).target;
  }
  async function retryWorkspace({project,environment,operationId,record,agentRepaired}) {
    // Retain the original landing in the next operation, including its discard authority.
    state.landed={...record?.draft?.landed,project,environment,creationOperationId:record?.draft?.landed?.creationOperationId || operationId};
    // A separate ensure call creates an owner outside the original attempt's discard authority.
    if(agentRepaired)state.landed.agentRepaired=true;
    state.target=landedProjectTarget(project);
    state.createProjectAgent=false;
    await submitContinuation(operationId);
  }
  async function submitContinuation(operationId) {
    if(!current())return;
    const nextDraft={...draftOf(state),operationId:null,continues:operationId};
    const attempt=submitCreateWorkspace({...nextDraft,projectName:optionalProjectName(state,snapshot),operationId:crypto.randomUUID(),draft:nextDraft});
    await attempt.ready;
    state.operationId=attempt.operationId;state.continues=operationId;
    await updateUiState(address,()=>draftOf(state));
    await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);
    const screen=openProgress(attempt.operationId);
    void attempt.completion.catch(async error=>{
      if(await attempt.get())return;
      await screen.close();await returnToWizard(error,operationId);
    });
  }
  async function resumeEnvironment({environment,operationId,record}) {
    // Resume creates the project later; keep its authority separate from the environment's.
    state.landed={...record?.draft?.landed,environment,environmentCreationOperationId:record?.draft?.landed?.environmentCreationOperationId || operationId};
    const id=environment.environment_id || environment.id;
    state.target={...environment,id,key:`${state.target.deviceId}/${id}`,deviceId:state.target.deviceId,kind:'environment',summaryLabel:environment.name};
    state.operationId=null;state.continues=operationId;
    await submitContinuation(operationId);
  }
  async function openProject(operationId,result) {
    const {deviceId}=state.target;
    const route=createdProjectRoute(deviceId,result.project,result.conversation);
    await cacheCreatedResources(deviceId,result);
    await consumeCreateWorkspaceAttempt(deviceId,operationId);
    await deleteDraft(address);
    if(!current())return;
    if(options.navigate)return options.navigate(route,result.project);
    return go(route);
  }
  async function retryAgent(payload) {
    const {project,environment,operationId}=payload;
    const conversation=await recoverProjectAgent(state.target.deviceId,project,state.projectAgent);
    const result={project,environment,conversation};
    if(state.withoutWorkspace)return openProject(operationId,result);
    await cacheCreatedResources(state.target.deviceId,result);
    await retryWorkspace({...payload,agentRepaired:true});
  }
  function openProgress(operationId) {
    if(!current())return {close:()=>{}};
    return openCreateWorkspaceProgress({operationId,deviceId:state.target.deviceId,target:state.target,targetSummary:targetText(state.target),
      onKeepProject:async()=>{await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);await deleteDraft(address);},onClose:({done}={})=>{if(done)void finishCreation(address,state.target.deviceId,operationId);if(document.activeElement===document.body)opener?.focus();},
      onBack:payload=>returnToWizard(payload?.record?.confirmation?.error || payload?.record?.error || ''),onRetryWorkspace:retryWorkspace,
      onResumeEnvironment:resumeEnvironment,
      onKeepEnvironment:async()=>{await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);await deleteDraft(address);},
      onDiscardEnvironment:async payload=>{await discardCreatedEnvironment({...payload,target:state.target});await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);await deleteDraft(address);},
      onDiscardProject:async payload=>{await discardCreatedProject({...payload,target:state.target});await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);await deleteDraft(address);},
      onRetryAgent:retryAgent,
      onOpenProject:({record,project})=>openProject(operationId,record.confirmation?.result || record.result || record.ack?.result || {project}),
      onOpenWorkspace:async({record,workspace})=>{
        const result=record.confirmation?.result || record.result || record.ack?.result || workspace;
        const route=createdWorkspaceRoute(state.target.deviceId,result);
        await cacheCreatedResources(state.target.deviceId,result);await consumeCreateWorkspaceAttempt(state.target.deviceId,operationId);await deleteDraft(address);navigate(route);
      }});
  }
  async function showProgress(operationId) {await detach();return openProgress(operationId);}
}
