import { uploadAttachment } from "./attachmentUpload.js";
import { isProjectSettings } from "./projectSettingsRoute.js";
import { watchSecretEnvironment } from "./secretEnvironmentContext.js";
import { agentIsRunning, agentWorkLabel } from "./agentRunning.js";
// The agent rail: the conversation surface for whatever the view area is
// standing in.
//
// It is two things. The BUBBLE STRIP is pinned to the right edge below the
// toolbar and never goes away: one bubble per agent, carrying that agent's
// unread count and whether it is working, so the state of every agent on this
// work item is legible with the rail fully collapsed. The strip is also the
// agent selector — there is no menu. Tapping a bubble expands the CONVERSATION
// PANEL to its left; tapping another switches which conversation is in it.
//
// One work item, one rail: `mountAgentRail` is given the route, resolves it
// against this device's cached rows (core/railWorkItem.js), and every agent it
// renders comes off that row's agents[]. A saved conversation is on the first
// frame out of the cache; a cold one asks the shared window syncer immediately
// and then moves only when that cache record moves.
//
// With one exception, and it is the project's agent. A project's agent is
// reachable from every workspace in the project — that is what makes it the
// project's — so a workspace's rail carries it as one bubble above a line, and
// pressing it stands this same rail on the project's conversation without the
// page leaving the workspace. The rail is on one of the two at a time and reads
// the other beside it, so the strip says what both are doing.

import { setAttr, setData } from "../dom.js";
import { AGENT_CAPABILITIES, AGENT_ROLES, modelForRole } from "./agentRoles.js";
import { chatStopsShort, whenReaderSettles, wireReaderMotion } from "./paintKeepingPlace.js";
import { createOpeningPosition } from "./openingPosition.js";
import { chatOverlaysPage, panelDocksByDefault } from "./railLayout.js";
import { App, go, replaceChatSelection, setChatAgentView } from "../app.js";
import { onDevicesChanged } from "../devices.js";
import { projectDeviceName } from "./projectDevice.js";
import { createPatternRenderer } from "./agentCanvas.js";
import { hashString } from "./patternMotion.js";
import { createAdoptingCall } from "./adoption.js";
import { agentDefaultsForWorkspace, agentDefaultsInWorkspace } from "./workspaceDefaults.js";
import { projectAgentChoiceOf } from "./projectAgentSetting.js";
import { deviceKey, workspaceKey } from "./deviceKey.js";
import {
  AGENT_STARTING,
  agentCanInterrupt,
  agentHeading,
  agentIsUp,
  agentIsWatched,
  agentSessionAnswered,
  agentSessionIsLive,
  agentStartFailure,
  agentRemovalWho,
  agentModelsSignature,
  canRemoveAgent,
  providerLabel,
  projectPin,
  railBubbles,
  railEntity,
  railHeaderName,
  railWorkStatus,
  rememberedAgentId,
  removeAgentConfirm,
  selectAgentId,
  startFailuresLearned,
} from "./agentRailModel.js";
import { agentModelsFromFeed } from "./agentModelBadge.js";
import { chatHeaderForm, chatHeadPlace, chatHeaderHtml, chatHeaderLayout } from "./chatHeader.js";
import { syncDeviceChip } from "./deviceChip.js";
import { createGitStatusTicker } from "./gitStatusTicker.js";
import { watchTimeUpdates } from "./timeUpdates.js";
import { createAgentSelection } from "./agentSelection.js";
import { NO_AGENT_CHOICE, activeModelLabel, agentChoiceParams, chosenProviderId } from "./agentChoice.js";
import { confirmAction, confirmActionAt } from "./confirm.js";
import {
  insertRecord,
  isProvisionalKey,
  patchRecord,
  projectPending,
  removeRecord,
} from "./optimistic.js";
import { patchList, rekeyEntry } from "./patchList.js";
import { createAwaitedAgent } from "./awaitedAgent.js";
import { caretIn, handOverAwaitedWords, hasAwaitedWords, mountAwaitedComposer, resetAwaitedWords } from "./awaitedComposer.js";
import { forgetCreatedAgent, resetCreatedAgents, settleCreatedAgents, withCreatedAgents } from "./createdAgents.js";
import { syncProjectAgents } from "./projectAgentsCache.js";
import { mountUsageLimitBanner } from "./usageLimits.js";
import { createTimelineSlice } from "./timelineSlice.js";
import { WALK, walkOlderPages } from "./olderPageWalk.js";
import { historyStartOf } from "./historyStart.js";
import { hide, motionSettled, reveal, setMotionRowHtml } from "./motion.js";
import { composerHtml, mountComposerModelMenu } from "./composer.js";
import { catalogForProvider, creatableCatalog, effortLevels, effortSupported, matchCatalogModel } from "./modelPicker.js";
import { markSeen } from "./inboxView.js";
import { agentReadCursor, agentUnreadCursor, createChatReadReporter, hasReadProgress, unreadPageCursor } from "./chatReadReporter.js";
import { onReaderReturns } from "./readerPresence.js";
import { notifySuccess } from "./notify.js";
import { spaceErrorNotice } from "./spaceNotices.js";
import { projectVisible } from "./spaceView.js";
import { COMPACTION_SAVED } from "./compactionPresentation.js";
import { contextFor, deviceContextIdentity, deviceFeedView } from "./deviceContexts.js";
import { deviceCatalog, followDeviceCatalog, modelPickerOpened } from "./inboxDevices.js";
import { createConversationCache, deletePendingPost, editPendingPost, withdrawProvisionalMessage } from "./conversationCache.js";
import { applyConversationReset, conversationResetSupportAddress, cachedConversationThreadId } from "./conversationReset.js";
import { syncThreadWindow, threadGenerationParam } from "./threadSync.js";
import { createUserMarksReader, userMarksAbove, userMarksSignature } from "./userMessageMarks.js";
import { createUserMarkJump } from "./userMarkJump.js";
import { mountReplyComposer, replyExcerpt } from "./replyComposer.js";
import { createMessageJump } from "./messageJump.js";
import { createArrivalMark } from "./arrivalMark.js";
import {
  conversationRecordAddress,
  creationMessageHasArrived,
  postSubmission,
  provisionalMessageEntry,
  stageSubmission,
  rekeyPostedMessage,
  settleProvisional,
} from "./threadSend.js";
import { createChatRepository } from "./chatRepository.js";
import { createSecretDraftService } from "./secretDrafts.js";
import { createSecretComposer, secretComposerAvailable } from "./secretComposer.js";
import { createSecretMetadataBinding } from "./secretMetadataBinding.js";
import { createChatSecretGrants, effectiveGrantRecipient } from "./chatSecretGrants.js";
import { createAgentRailContext } from "./agentRailContext.js";
import { standHostedHead } from "./hostedChatHead.js";
import { replaceAround } from "./replaceAround.js";
import { contextShareOf } from "./contextShare.js";
import { pageHash } from "./deviceDialogHistory.js";
import { hashFromRoute, hasChatPlace, routeFromHash, sameChatHost, supportsChatAgentRoute } from "./router.js";
import { notifyThreadReaders, registerSyncThread, syncPaneShown, threadReaderIsHere } from "./syncVisibleScopes.js";
import { lazyViewReadsEnabled, wakeScopedSync } from "./scopedSyncRuntime.js";
import { createRailWorkItem } from "./railWorkItem.js";
import { forgetRevisionBodies, revisionContents } from "./revisionBodies.js";
import { readCached, subscribeCache } from "./localCache.js";
import { scopeFor } from "./cacheScope.js";
import { replyOrNothing } from "./session.js";
import { bridgeCapabilities } from "./changeEvents.js";
import { assetOpener, threadAttachmentAsset } from "./assetStream.js";
import { fetchThreadAttachment } from "./threadAttachmentPages.js";
import { refreshFeed, subscribeFeed } from "./taskFeed.js";
import { subscribeReferenceIndex } from "./referenceIndex.js";
import { agentLabels as agentLabelsOf, assignableAgents } from "./trackerAssignee.js";
import { toolbarIdentity } from "./toolbarModel.js";
import { esc, workspaceTakesNoAgentText } from "./text.js";
import {
  activityRunDrawn,
  activityRunThroughAt,
  activityRunDigestsAt,
  activityRunOpenKeysAt,
  chatPaintFingerprint,
  createThreadCache,
  cutRunKeyAt,
  digestsOf,
  operationRowElement,
  paintThreadEntries,
  paintThreadKeepingPlace,
  goToMessage, goToUserMessage,
  isWireItem,
  jumpToUserMessage,
  showUserTickLoading,
  scheduleUserMessageTickSync,
  syncUserMessageTicks,
  readThroughSequence,
  firstSequenceInView,
  refreshThreadTimes,
  pressedActivityRun,
  revealThreadSequence,
  threadOfferState,
  timelineEntries,
  wireThreadAttachments,
  wireThreadOptions,
  wireThreadPostActions,
  displacedPostEdits,
  wireThreadComposer,
  threadItemKey,
  pressIsTheBrowsers,
  wireThreadLinks,
  wireThreadRevisionLinks,
  wireThreadSentMessages,
  wireThreadArrivals,
} from "./thread.js";
import { createActivityRuns } from "./activityRuns.js";
import { mountChatUnreadPill } from "./newMessagesPill.js";
import { createUnreadMarker, isAgentMessage } from "./unreadAnchor.js";
import { wireExpansionReveal } from "./revealExpanded.js";
import { digestCovering, lastRunBoundary, runDigestToFetch } from "./activityDigest.js";
import { timedPaint } from "./paintTiming.js";
import { mountAgentActivity } from "./agentActivity.js";
import { openSurfaceOverlay } from "./agentSurfaces.js";
import { voiceAvailability } from "./voiceAvailability.js";
import { mountAgentTasks } from "./trackerAgentTasksEntry.js";
import { mountAgentLineage } from "./agentLineage.js";
import { buildAgentChatRoute } from "./agentLineageModel.js";
import { BUILD_AGENTS_KEY, TASKS_ENTRY_KIND } from "./agentSurfacesModel.js";
import { mountAgentObservation } from "./agentObservation.js";
import { createTaskCompletionTracker } from "./taskCompletionModel.js";
import { mountTaskCompletionToast } from "./taskCompletionToast.js";
import { surfaceMenuGroup, surfacesAfterGrace } from "./agentSurfacesModel.js";
import {
  compactAgentMessage,
  defaultDetail,
  detailFromRecord,
  detailMenuGroup,
  detailToRecord,
  freshDetailOptions,
  toggledDetail,
  digestsAtDetailLevel,
  itemsAtDetailLevel,
  readThroughHiddenItems,
} from "./conversationDetail.js";
import { uiAddress, watchUiState } from "./localUiState.js";
import { surfaceSessionGeneration } from "./surfacesCache.js";
import { groupedMenuButtonMarkup, mountMenuIfChanged } from "./splitButton.js";
import { mountAgentTab } from "./surfaceTabs.js";
import { projectBadgeAt, projectBadgeSignature } from "./environmentIdentity.js";
import { agentIconHtml, harnessIconHtml } from "./harnessIcon.js";
import { PIN_CLASS, pinButtonHtml, syncPinButton } from "./pinControl.js";
import { createWatchToggle } from "./watchToggle.js";
import {
  compactionLimitOfOptionId,
  compactionMenuGroup,
  compactionMenuOptions,
  createCompactionChoice,
} from "./conversationCompaction.js";
import { notifyCommandFailure } from "./commandRefusal.js";
import { creationChoice, providerInSameFamily, providerShortName } from "./providerCatalog.js";
import { createAlertPanelSlot } from "./alertPanel.js";
import { keepsAlerts, onAlertsChanged } from "./alertStore.js";
import { wireAnswerJumps } from "./alertReplies.js";
import { STARTING_LEVEL } from "./attentionLevel.js";
import { followDeviceLevels } from "./deviceLevels.js";
import { followInboxPin, syncInboxPinButton } from "./inboxPinControl.js";
import { levelBellHtml, mountLevelBell } from "./levelBell.js";
import { levelFieldHtml, levelParam, mountLevelField } from "./levelField.js";
import { onLevelPicked, pickLevel, shownLevel } from "./levelChanges.js";
import { alertsAt, alertsAtPlaces, bubbleHtml as attentionHtml, bubbleOf } from "./attentionBubble.js";
import { mountComposerClearance } from "./composerClearance.js";
import { captureOutgoingMessage, createOutgoingSends } from "./outgoingMotion.js";
import { createChatPanelMotion } from "./chatPanelMotion.js";
import { createChatTitleMotion } from "./chatTitleMotion.js";
import { createRailBubbleTooltip } from "./railBubbleTooltip.js";
import { workspaceDisplayName, workspaceRecoveryBlocked } from "./workspaceModel.js";
import { ICON_AGENT, ICON_ELLIPSIS } from "./icons.js";
import { newIcon } from "./newIcon.js";
import { canRenameAgent, openAgentEditor } from "./editAgent.js";
import { onDeviceMethodSupportChanged, readDeviceMethodSupport } from "./deviceMethodSupport.js";
import { agentNameRefusal, normalizedAgentName } from "./agentName.js";
import { agentNameInputAttributes, agentNameNoteHtml, wireAgentNameField } from "./agentNameField.js";
import "../styles/shell.css";
import { fieldTraits } from "./fieldTraits.js";

/** How close to the top of the conversation counts as asking for the page
 *  above it. Not zero: a reader flicking upwards should have the history on
 *  its way before they land, so the join is one they scroll through rather
 *  than wait at. */
const OLDER_ITEMS_TRIGGER_PX = 120;

/** How history is read on the way to a message the reader pressed a marker
 *  for, which nobody watches arrive: the most messages the bridge ships in a
 *  page, and ten pages to each write of the record. */
const JUMP_STRETCH = { limit: 200, pages: 10 };

/** Where the reader's pin choice is kept. Named for what the flag used to mean
 *  — the panel out or shut — and holding what it means now: docked beside the
 *  work, or a popover on the bubble strip. One key, so a reader who had the
 *  panel out keeps a pinned panel. */
/** The thing this rail's pin docks, as the reader would name it. */
const PANEL_SUBJECT = "conversation";
const POPOVER_CLASS = "rail-popover";
const COLLAPSED_CLASS = "rail-collapsed";
const ANCHOR_PROPERTY = "--rail-anchor";
/** Every control on the strip that selects something: the bubbles and the
 *  `+`, not the line under the project's agent. */
const STRIP_BUTTONS = ".rail-strip > [data-bubble]";
const COMPOSER_IDS = { input: "railinput", send: "railsend", hint: "railhint" };
const NEW_AGENT_NAME_ID = "rail-new-agent-name";
const RAIL_STATUS_ID = "rail-status";
const RAIL_STATUS_LEAD_ID = "rail-status-lead";
const RAIL_STATUS_GIT_ID = "rail-status-git";
const RAIL_RUNTIME_ID = "rail-runtime";
const RAIL_ACTIVITY_ID = "rail-activity";
const RAIL_OBSERVATION_ID = "rail-observation";
const STATUS_TEXT_SELECTOR = ".rail-status-text";
const SURFACE_MENU_CLASS = "rail-surface-menu";
const SURFACE_MENU_SELECTOR = `.${SURFACE_MENU_CLASS}`;
/// The bell and the …, kept as one through a rebuild of the head around them.
const HEAD_MENUS_SELECTOR = "[data-chat-head-menus]";
const SURFACE_MENU_LABEL = "⋯";
/// The …'s conversation verbs, by the id their rows carry.
const SECRETS_OPTION = "conversation:secrets";
const RENAME_OPTION = "conversation:rename";
const CLEAR_OPTION = "conversation:clear";
const SURFACE_MENU_TITLE = "Conversation menu";
const AGENT_NOT_YET_BORN = "ghost";
const COMPACTION_REFUSED = "Build could not change when this chat compacts.";
const WATCH_UNSUPPORTED = "This device does not support changing who watches this chat.";
const COMPACTION_UNSUPPORTED = "This device does not support changing when this chat compacts.";

// What makes this page's faces this page's own. An agent's pattern is drawn
// from its id, so without a salt every agent would move exactly the same way on
// every load, forever. One salt per page load, shared by every rail on it: the
// same agent looks like itself all session and like something else tomorrow.
const PATTERN_SEED_SALT = Math.floor(Math.random() * 0x100000000);

/** The seed the painter moves an agent's pattern by. */
const patternSeed = (agentId) => (hashString(agentId) ^ PATTERN_SEED_SALT) >>> 0;

const operationIsUncertain = (error) =>
  error?.uncertain === true || (error?.timedOut === true && error?.uncertain !== false);

const providerChoiceIsCompatible = (offered, chosen, requested) =>
  !!requested && (requested === chosen || providerInSameFamily(offered.providers, requested) === chosen);

const clampKnownModelChoice = (provider, providerCatalog, choice, matchedModel) => {
  const efforts = effortLevels(providerCatalog.efforts || [], matchedModel);
  const effort = effortSupported(providerCatalog.models || [], matchedModel.id) && efforts.includes(choice.effort)
    ? choice.effort
    : "";
  return { provider, model: matchedModel.id, effort };
};

const clampStoredAgentChoice = (catalog, choice) => {
  const offered = creatableCatalog(catalog || {});
  const provider = chosenProviderId(offered, choice);
  if (!providerChoiceIsCompatible(offered, provider, choice.provider)) return { provider, model: "", effort: "" };
  const providerCatalog = catalogForProvider(offered, provider);
  const matchedModel = matchCatalogModel(providerCatalog.models || [], choice.model || "");
  if (matchedModel) return clampKnownModelChoice(provider, providerCatalog, choice, matchedModel);
  // A refresh can restore a missing offer while the form is open.
  return { provider, model: choice.model || "", effort: choice.effort || "" };
};

const recoveryExcerpt = (recovery) => {
  const body = recovery.body.trim();
  if (body) return body.length > 80 ? `${body.slice(0, 77)}…` : body;
  return `${recovery.attachmentCount} attachment${recovery.attachmentCount === 1 ? "" : "s"}`;
};

/** An agent that was already running did not fail to start: its recording was
 *  refused, or may have reached it before the error. */
const executionErrorHeading = ({ recordingWhileRunning, deliveryUncertain }) => {
  if (!recordingWhileRunning) return "Message saved; agent did not start";
  return deliveryUncertain ? "Delivery uncertain" : "Recording not sent";
};

const recoveryHeading = (recovery) => {
  if (recovery.durable) return recovery.status === "uncertain" ? "Message outcome unresolved" : "Your message wasn’t saved";
  if (recovery.kind === "creation" && recovery.status === "uncertain") return "Agent creation uncertain";
  if (recovery.status === "execution_error") return executionErrorHeading(recovery);
  return recovery.status === "uncertain" ? "Delivery uncertain" : "Message not sent";
};

const legacyRecoveryAction = (recovery) => {
  if (recovery.status !== "uncertain") return "Retry";
  return recovery.kind === "creation" ? "Retry creation" : "Check delivery";
};

const recoveryAction = (recovery) => {
  if (recovery.retrying) return '<button type="button" data-recovery-action="retry" disabled>Retrying…</button>';
  if (!recovery.canRetry) return "";
  const label = recovery.retryPost ? "Retry" : recovery.durable && recovery.status === "uncertain" ? "Check again" : legacyRecoveryAction(recovery);
  return `<button type="button" data-recovery-action="retry">${label}</button>`;
};

const recoveryNeedsRefresh = (recovery) => recovery.durable && recovery.status === "rejected";

const chatRecoveryHtml = (controller) => controller.recoveries().map((recovery) =>
  `<div class="chat-recovery-entry" data-operation="${esc(recovery.operationId)}">
    <span><strong>${recoveryHeading(recovery)}</strong>
      <span>${esc(recoveryExcerpt(recovery))}</span>
      ${recovery.error ? `<span>${esc(recovery.error)}</span>` : ""}
    </span>
    ${recoveryAction(recovery)}
    ${recovery.canDismiss && !recovery.retrying ? '<button type="button" data-recovery-action="dismiss">Dismiss</button>' : ""}
  </div>`,
).join("");

const harnessChoicesHtml = (providers, chosen) => providers.map((provider) =>
  `<button class="rail-harness-choice${provider.id === chosen ? " chosen" : ""}" type="button"
    data-provider="${esc(provider.id)}" aria-pressed="${provider.id === chosen}"${provider.unavailableReason ? " disabled" : ""}>
    ${harnessIconHtml(provider.id)}<span>${esc(provider.label)}</span>
  </button>`,
).join("");

const harnessPickerHtml = (providers, chosen) => {
  const reason = providers.map(provider => provider.unavailableReason).filter(Boolean).join(" ");
  return `<div class="rail-harness-picker" role="group" aria-label="Agent harness">${harnessChoicesHtml(providers, chosen)}</div>
    ${reason ? `<p class="dim">${esc(reason)}</p>` : ""}`;
};

const harnessPickerKey = (providers) =>
  providers.map(({ id, label, unavailableReason }) => [id, label, unavailableReason]);

const conversationIdOf = (agent) => agent?.conversation_id || agent?.id || "";
const conversationResetParams = (reset, context, entity) => ({
  project_id: context.projectId || entity.projectId,
  entity_id: reset.identity.entityId, agent_id: reset.identity.agentId,
  conversation_id: reset.identity.conversationId, expected_thread_id: reset.threadId,
  provider: reset.choice.provider, model: reset.choice.model || "", effort: reset.choice.effort || "",
  max_context_tokens: reset.maxContextTokens,
});

/** What the rail talks through: the cache and the conversations of the machine
 *  the surface above it is standing on, both handed down by that surface. A
 *  standalone mount (the pane suites) brings only a caller, and the rail makes
 *  its own repository over it. */
function railChatDependencies(context) {
  // Every read this rail makes is addressed through the scope of the machine it
  // is mounted on. A view that owns one hands it down; standing alone, the rail
  // takes the same object the rest of that device's surfaces hold.
  const cacheScope = context.cacheScope || scopeFor(context.deviceId);
  const injectedRepository = context.chatRepository;
  return {
    cacheScope,
    ownsRepository: !injectedRepository,
    repository: injectedRepository || createChatRepository({
      scope: cacheScope || {},
      viewingContext: context.viewingContext || App.viewingContext,
      call: (...args) => context.call(...args),
      writeOperations: context.writeOperations,
    }),
  };
}

/** The store the composer's tray paints from while this rail stands on the
 *  project's conversation reached from a workspace: the workspace leads the
 *  chips the reader collected, and cannot be taken off.
 *
 *  A wrapper rather than a write into the store: nothing else on screen is
 *  standing in that workspace, and the store is the whole app's. The tray hands
 *  back the indices it rendered, so the stamp's place comes off them on the way
 *  down.
 */
function stampedViewingContext(store, initialStamp) {
  let stamp = initialStamp;
  const listeners = new Set();
  const offset = () => stamp && store?.isEnabled?.() !== false ? 1 : 0;
  const wrapped = {
    ...store,
    snapshot() {
      const held = store?.snapshot?.();
      return offset() ? { version: 1, items: [stamp, ...(held?.items || [])] } : held;
    },
    remove: (index) => store?.remove?.(index - offset()),
    removeMany: (indices) => store?.removeMany?.(indices.map((index) => index - offset())),
    subscribe(listener) {
      listeners.add(listener);
      const stop = store?.subscribe?.(() => listener(wrapped.snapshot()));
      return () => { listeners.delete(listener); stop?.(); };
    },
    retarget(next) {
      stamp = next;
      for (const listener of listeners) listener(wrapped.snapshot());
    },
  };
  return wrapped;
}

/** Whether the conversation is the page's own. A rail no host shows over
 *  another page always is. */
const standsOnOwnPage = (context) => context.routeBound?.() ?? true;

/** The workspace a message is stamped with: the one this rail reached the
 *  project's conversation from, while that is still where the reader stands. */
const standingStamp = (context, fromWorkspace) => (standsOnOwnPage(context) ? fromWorkspace : null);

const railStandingPlace = (context) => {
  const store = context.viewingContext || App.viewingContext;
  const stamp = standingStamp(context, context.fromWorkspace || null);
  return { composerViewingContext: stampedViewingContext(store, stamp) };
};

/** Asks, each time it is called, whether this rail's conversation may hear what
 *  the page shows (core/contextShare.js). Null where no host can show the
 *  conversation over another page, and the page's context is always its own. */
const contextShareFor = (context, conversationProjectId) => (context.standingPlace
  ? () => contextShareOf(
    { deviceId: context.deviceId, projectId: conversationProjectId() },
    context.standingPlace(),
    { onOwnPage: standsOnOwnPage(context) },
  )
  : null);

/** The workspace whose page a hosted project conversation is shown over. The
 *  reader chose the project's conversation and walked on to one of its
 *  workspaces: the host keeps the conversation (#1667), no route says where it
 *  was reached from, and "this workspace" still has to mean something to the
 *  agent. Null on the conversation's own page, where the route says it, and
 *  wherever the page is not this conversation's to hear about. */
const shownOverWorkspaceId = (context, share) => (
  context.kind === "project" && !standsOnOwnPage(context) && share?.().shared
    ? context.standingPlace()?.workspaceId || null
    : null);

/** That workspace as a message wears it. Asked as each message leaves, so the
 *  id is always the page's; the name is learned from the cache and held only
 *  for the workspace it was read for. */
function pageWorkspaceStamps(context, share, readName) {
  let named = null;
  const id = () => shownOverWorkspaceId(context, share);
  const stampOf = (workspaceId, name) => workspaceStamp({ kind: "workspace", workspaceId }, name);
  return {
    id,
    stamp() {
      const workspaceId = id();
      if (!workspaceId) return null;
      return named?.workspace_id === workspaceId ? named : stampOf(workspaceId);
    },
    /** Resolves true once a name the stamp did not have is in it. */
    async learn() {
      const workspaceId = id();
      if (!workspaceId || named?.workspace_id === workspaceId) return false;
      const name = await readName(workspaceId);
      if (!name || id() !== workspaceId) return false;
      named = stampOf(workspaceId, name);
      return true;
    },
  };
}

function withEnvironmentSecretScope(scopes, environmentId) {
  if (!environmentId) return scopes;
  return [...scopes.map(scope => ({ ...scope, environmentId })), { environmentId }];
}

export function createRailChatOwnership(repository, key, entityOf, { metadataCache = null, projectId = null } = {}) {
  let provisional = null;
  const metadataScopes = new Map();
  const trackMetadata = (scope, active) => {
    if (!metadataCache || !scope.projectId) return;
    const scopeKey = JSON.stringify(scope);
    if (!metadataScopes.has(scopeKey)) metadataScopes.set(scopeKey, metadataCache.track(scope, { active }));
  };
  const trackProjectMetadata = (scopeProjectId) =>
    trackMetadata({ projectId: scopeProjectId }, () => repository.active);
  trackProjectMetadata(projectId);
  const addressFor = (entity, agent) => {
    const execution = entity.executionContext;
    if (execution) {
      return {
        entityId: execution.entity_id,
        agentId: execution.agent_id,
        conversationId: execution.conversation_id,
        threadId: execution.agent?.thread_id || agent.thread_id,
        threadGenerationRevision: execution.agent?.thread_generation_revision || agent.thread_generation_revision,
      };
    }
    return { entityId: entity.entityId, agentId: agent.id, conversationId: conversationIdOf(agent), threadId: agent.thread_id, threadGenerationRevision: agent.thread_generation_revision };
  };
  return {
    controllerFor(agent) {
      const entity = entityOf();
      if (!agent || !entity.entityId) return null;
      const scopeProjectId = entity.projectId || projectId || null;
      trackProjectMetadata(scopeProjectId);
      const address = addressFor(entity, agent);
      const controller = repository.controller(address);
      if (address.threadId) trackMetadata({
        projectId: scopeProjectId, ownerId: address.entityId, agentId: address.agentId,
        conversationId: address.conversationId, generation: address.threadId, draftId: null,
      }, () => repository.isCurrentConversation(address));
      const digest = entity.executionContext?.agent || agent;
      controller.absorbAgent({ ...digest, id: address.agentId });
      return controller;
    },
    provisional() {
      const entity = entityOf();
      if (!provisional) {
        provisional = repository.provisional(`new:${key}`, {
          entityId: entity.entityId || key,
          conversationId: `new:${key}`,
        });
      }
      return provisional;
    },
    resolve(controller, identity) {
      return repository.resolveProvisional(controller, identity);
    },
    releaseProvisional() {
      provisional = null;
    },
    dispose() {
      for (const stop of metadataScopes.values()) stop();
      metadataScopes.clear();
    },
  };
}

/** The other record kind the rail reads itself, beside the work item
 *  core/railWorkItem.js resolves: the machine's project list. Both are the
 *  sync layer's to write. */
const PROJECTS_RECORD_KIND = "projects";

/** One conversation record, named, so a watcher can tell whether the panel has
 *  moved to another one. */
const threadAddressKey = (address) =>
  address ? [address.deviceId, address.entityId, address.sub].join("|") : "";

const fallbackCacheEntityId = (context, railEntityId) => {
  if (context.kind === "task") return context.taskId;
  return railEntityId || null;
};
const cacheEntityId = (identity, context, railEntityId) => identity?.entityId || fallbackCacheEntityId(context, railEntityId);
const cacheAgentId = (identity, selectedId) => identity?.agentId || selectedId || "";
const cacheConversationId = (identity, selectedId) => identity?.conversationId || selectedId || "";

function addressedCacheIdentity({ cacheScope, context, railEntityId, selectedId, controller }) {
  if (!cacheScope) return null;
  const identity = controller?.identity;
  const entityId = cacheEntityId(identity, context, railEntityId);
  if (!entityId) return null;
  const agentId = cacheAgentId(identity, selectedId);
  const conversationId = cacheConversationId(identity, selectedId);
  return cacheScope.address({ entityId, agentId, conversationId, threadId: identity?.threadId });
}

/** The canvas follows the button's ink, including its active and ghost states. */
const patternInk = (button) => button && globalThis.getComputedStyle?.(button).color || "";

/** Which painter belongs to which bubble. An agent's is its id; a ghost has no
 *  id and there is only ever one of it. */
const faceKey = (type, agentId) => (type === "agent" ? `agent:${agentId || ""}` : type);

const bubbleKey = (bubble) => faceKey(bubble.type, bubble.id);

// What survives a remount. The rail is rebuilt whenever the view under it is
// (a tab switch re-renders the surface), so the human's choices — which agent
// is open, whether the panel is out, and anything typed but not
// sent — are kept here rather than in the DOM that is about to be replaced.
// What the next agent on a work item will be created as — the harness card the
// human pressed and the model menu's selection, held until there is an agent to
// write them to. Nothing goes to the bridge until then: there is no entity
// choice worth writing for a checkout that may never be adopted.

/** Forget what the rail remembers. For tests, and for a session teardown — the
 *  drafts and choices belong to the person who was signed in. */
export function resetAgentRailMemory() {
  // Chat/view memory belongs to the injected application repository and is
  // retired with its account/device scope. What is left here is the session's
  // memo of the bodies a conversation points at.
  forgetRevisionBodies();
  resetAwaitedWords();
  resetCreatedAgents();
}



/** Whether the panel is docked before anyone has said. Beside the work it is:
 *  the conversation and the work are both on screen and neither costs the other
 *  anything. Laid over the work it is not, or a workspace opens showing its
 *  conversation and nothing else — no Files, no Changes, and nothing on screen
 *  saying the strip is the way back to them. A reader who has made the choice
 *  keeps it, at either width. */
const PINNED_ADDRESS = uiAddress({ view: "agent-rail", kind: "fold", sub: "pinned" });

/** Which way the popover faces, which is which way the strip runs: down the
 *  view's right edge on a desktop, across its foot on a phone. */
const stripRunsAcross = () => chatOverlaysPage();

/** The count over a bubble's face, hidden while nothing is waiting. The `+` is
 *  a control rather than a conversation, so nothing is ever waiting on it. */
const bubbleCountHtml = (bubble) => attentionHtml(bubble, {
  key: `rail:${bubble.type}:${bubble.id}`, className: "rail-count", compact: true, keepClass: true,
});

/** A pattern IS the bubble's face, so it takes the label's place: a canvas for
 *  core/agentCanvas.js to paint into. The project's own initial keeps a label,
 *  and the bubble that adds an agent wears the agent's icon with a plus. */
const bubbleFaceHtml = (bubble) => {
  if (bubble.type === "add") return newIcon(ICON_AGENT);
  const icon = bubble.icon ? agentIconHtml(bubble.icon, "empty") : "";
  const count = bubbleCountHtml(bubble);
  if (bubble.pattern) return `${icon}<canvas class="rail-glyph" aria-hidden="true"></canvas>${count}`;
  return `${icon}<span class="rail-bubble-label">${esc(bubble.label)}</span>${count}`;
};

const bubbleClasses = (bubble) => {
  const classes = ["rail-bubble", `rail-bubble-${bubble.type}`];
  // The project's own agent, on the project's own page: squared off and
  // wearing the initial, the way it is above the line on a workspace's strip.
  if (bubble.project && bubble.type !== "project") classes.push("rail-bubble-project");
  if (bubble.active) classes.push("active");
  if (bubble.working) classes.push("working");
  if (bubble.starting) classes.push("starting");
  // An agent the reader does not watch, on the strip only while it is open (#105).
  if (bubble.unwatched) classes.push("rail-bubble-unwatched");
  return classes.join(" ");
};

// Keep the tooltip while announcing every unread badge in the accessible name,
// which an aria-label would otherwise override.
const bubbleAccessibleName = (bubble) =>
  [bubble.title, bubble.type === "project" || bubble.project
    ? bubble.tooltip?.workMode && agentWorkLabel(bubble.tooltip.workMode) : "",
    bubbleOf(bubble)?.label].filter(Boolean).join(", ");

export function bubbleHtml(bubble) {
  // The line between the project's agent and this work item's own. It says
  // nothing and is pressed by nobody, so it is not a button.
  if (bubble.type === "separator") return `<div class="rail-sep" role="separator"></div>`;
  // Each says what it opens, and whether it has, in its markup: the strip is
  // repainted on every push, and markup that left these to syncPopover had them
  // stripped and written back each time.
  const pattern = bubble.pattern ? ` data-pattern="${esc(String(bubble.pattern))}"` : "";
  const tooltipFacts = bubble.tooltip || { name: bubble.title, work: "", provider: "", model: "", status: "idle" };
  const workMode = tooltipFacts.workMode || "";
  const tooltip = bubble.type === "add" ? ` title="${esc(bubble.title)}"`
    : ` data-rail-tooltip="${esc(JSON.stringify(tooltipFacts))}"`;
  return `<button type="button" class="${bubbleClasses(bubble)}" data-bubble="${esc(bubble.type)}"
    data-agent="${esc(bubble.id)}" data-work-mode="${esc(workMode)}"${pattern}${tooltip}
    aria-label="${esc(bubbleAccessibleName(bubble))}" aria-expanded="${Boolean(bubble.expanded)}"
    aria-controls="rail-panel">${bubbleFaceHtml(bubble)}</button>`;
}

export function syncStripPainters(bubbles, painted, faces) {
  bubbles.forEach((bubble, index) => {
    const face = faces.get(bubbleKey(bubble));
    if (!face) return;
    face.renderer.setWorking(!!bubble.working);
    // Keep the face dim behind the pill. Its colour stays the agent's.
    const unread = Boolean(bubbleOf(bubble));
    const ink = patternInk(painted[index]);
    if (face.ink !== ink) {
      face.ink = ink;
      face.renderer.setInk(ink);
    }
    if (face.dimmed !== unread) {
      face.dimmed = unread;
      face.renderer.setDimmed(unread);
    }
  });
}

/** Write a line only when its words moved. */
function setWords(element, words) {
  const text = element.querySelector(STATUS_TEXT_SELECTOR);
  if (text.textContent !== words) text.textContent = words;
}

/// How long the turn has run, over the room the composer keeps for it. It
/// ticks, so it is a neighbour of the box and never writes inside it (#138).
function paintRuntime(runtime, { working, workMode }) {
  if (!working) return hide(runtime, { axis: "width" });
  setData(runtime, "workMode", workMode || "");
  setAttr(runtime, "aria-label", `${agentWorkLabel(workMode)} · ${working}`);
  setWords(runtime, working);
  return reveal(runtime, { axis: "width" });
}

/// How the agent's session is starting, until it has a turn to clock.
function paintStatusLead(lead, { starting }) {
  if (!starting) return hide(lead, { axis: "width" });
  setWords(lead, starting);
  return reveal(lead, { axis: "width" });
}

/// One ticker per git line, kept with the element it paints so a rail that is
/// rebuilt around it does not lose the characters standing there.
const gitTickers = new WeakMap();

function gitTickerFor(git) {
  const standing = gitTickers.get(git);
  if (standing) return standing;
  const ticker = createGitStatusTicker(git);
  gitTickers.set(git, ticker);
  return ticker;
}

/// The git facts move a character at a time rather than being redrawn: digits
/// roll in place, a section that arrives cascades in, one that goes cascades
/// out. core/gitStatusTicker.js does the moving.
function paintStatusGit(git, status) {
  return gitTickerFor(git).show(status.git);
}

const railStatusRowHtml = () =>
  `<div class="rail-status" id="${RAIL_STATUS_ID}" hidden>
    <span class="rail-status-lead" id="${RAIL_STATUS_LEAD_ID}" hidden><span class="rail-status-text"></span></span>
    <span class="rail-status-git mono" id="${RAIL_STATUS_GIT_ID}" hidden></span>
  </div>`;

const railRuntimeHtml = () =>
  `<span class="rail-runtime rail-status-working" id="${RAIL_RUNTIME_ID}" role="img" hidden><span class="rail-status-text"></span></span>`;

const railObservationHostHtml = () =>
  `<div class="agent-observation-host" id="${RAIL_OBSERVATION_ID}" hidden></div>`;

/** The conversation's …: a menu in sections (core/splitButton.js), or nothing
 *  for a head with no sections to offer. */
function surfaceMenuHtml(groups) {
  return groups.length ? groupedMenuButtonMarkup(SURFACE_MENU_LABEL, groups, { title: SURFACE_MENU_TITLE, iconHtml: ICON_ELLIPSIS }) : "";
}

function surfaceMenuRegionHtml(groups) {
  return `<span class="${SURFACE_MENU_CLASS}">${surfaceMenuHtml(groups)}</span>`;
}

/** What the remove button says it will do, in the same words as the
 *  confirmation it opens (core/agentRailModel.js's `agentRemovalWho`). */
const removeButtonTitle = (removalWho) => `Remove ${removalWho} from this branch`;

/** The button that takes this agent off the branch, or nothing when it cannot be. */
function railRemoveButtonHtml(removalWho, removable) {
  if (!removable) return "";
  const removeTitle = removeButtonTitle(removalWho);
  return `<button type="button" class="btn mini rail-remove" title="${esc(removeTitle)}"
        aria-label="${esc(removeTitle)}">Done</button>`;
}

/** The project a conversation belongs to, as the way to its page.
 *
 *  It rides the head of a project's conversation opened from a work item,
 *  because that is the one place the page behind the panel is about something
 *  else and nothing else on screen says where this conversation lives. An
 *  anchor, because a project page has a URL of its own: middle-click and
 *  Cmd-click open it in a tab, exactly as they do on a reference in the
 *  conversation below. */
function railProjectChipHtml(chip) {
  if (!chip) return "";
  const label = `Go to ${chip.name}`;
  return `<a class="rail-project-chip" href="${esc(hashFromRoute(chip.route))}"
        title="${esc(label)}" aria-label="${esc(label)}">${esc(chip.name)}</a>`;
}

/** What the head is fingerprinted by where the chip is concerned: the project
 *  it names, which the rail learns after the first paint. */
const chipMark = (chip) => chip?.name || "";

/// What a head shows when the caller does not say. A spread rather than eight
/// parameter defaults: each default is a branch, and the head was over the
/// complexity cap by carrying them.
const HEAD_DEFAULTS = Object.freeze({
  provider: "",
  isProjectAgent: false,
  projectBadge: null,
  removable: false,
  menuGroups: [],
  heading: null,
  pinned: true,
  removalWho: "",
  projectChip: null,
  /// Where the conversation is, as `chatHeadPlace` says it (#1664). Null on a
  /// head that is not told, which then wears the compact form with no scope.
  place: null,
});

export function panelHeadHtml(who, _mode, given = {}) {
  const head = { ...HEAD_DEFAULTS, ...given };
  // The head's own markup is the conversation's (core/chatHeader.js); what the
  // rail adds to it are its controls, in the order they have always stood.
  // The bell stands beside the … as it does in a task's head (#575); the
  // agent's secrets are in the … (`conversationMenuGroup`).
  const controlsHtml = `
    ${railRemoveButtonHtml(head.removalWho || who, head.removable)}
    ${railProjectChipHtml(head.projectChip)}
    ${pinButtonHtml({ subject: PANEL_SUBJECT, pinned: head.pinned })}
    <div class="chat-head-menus" data-chat-head-menus>${levelBellHtml()}${surfaceMenuRegionHtml(head.menuGroups)}</div>
  `;
  return chatHeaderHtml({
    ...head.place,
    name: who,
    heading: head.heading,
    agentId: head.agentId,
    provider: head.provider,
    isProjectAgent: head.isProjectAgent,
    projectBadge: head.projectBadge,
    controlsHtml,
  });
}

/** The workspace this rail got to the project's conversation from, as a message
 *  wears it (core/viewingContext.js), or null when the work item below is not a
 *  workspace: the id the rail was mounted with, and the name the workspace list
 *  gives it — falling back to the id, which is what the toolbar shows until
 *  that list is on disk.
 *
 *  The project's agent is reachable from every workspace in the project, so
 *  "this workspace" is a question it cannot answer unless the message says. */
const workspaceStamp = (context, name) =>
  context.kind === "workspace" && context.workspaceId
    ? { kind: "workspace", workspace_id: context.workspaceId, name: name || context.workspaceId }
    : null;

/** The project's conversation as a context of its own: this device's caller,
 *  cache and conversations, pointed at the project above the work item. Its
 *  agent is not the work item's selected agent, so the shared selection handle
 *  is deliberately left behind — and what it carries instead is the workspace
 *  it was reached from, which every message sent from here says. */
const projectAgentContext = (context, known, workspaceName, openAgentId = null) => ({
  ...context,
  kind: "project",
  projectId: context.projectAgent.projectId,
  entityId: known.entityId,
  workspaceId: null,
  pinnedOnly: true,
  fromWorkspace: workspaceStamp(context, projectVisible(context.deviceId, context.projectAgent.projectId) ? workspaceName : null),
  selection: null,
  openAgentId,
  projectAgent: { ...context.projectAgent, ...known },
});

/** The work item's own context again, with the agent whose bubble asked for it
 *  open — or, where the `+` asked, the chooser up and no conversation open. */
const workItemContext = (context, known, { openAgentId = null, addingAgent = false } = {}) => ({
  ...context,
  openAgentId,
  addingAgent,
  projectAgent: { ...context.projectAgent, ...known },
});

/**
 * Mount the rail for one work item.
 *
 * `context` is `{ kind: "branch", projectId, branch }` or
 * `{ kind: "task", projectId, taskId }`, optionally carrying a `selection`
 * (core/agentSelection.js) — the shared handle the surface beside the rail
 * reads, so its polls and its review comments name the agent whose bubble is
 * open — and an `adopting` supplier, the view's adopter for the checkout under
 * it (core/adoption.js `createAdopters`), so the rail does not claim a checkout
 * a sibling surface is claiming too. Returns `{ dispose() }`; disposing tears
 * down the client view only — PTYs and conversations are the daemon's.
 *
 * `projectAgent: { projectId }` asks for a second conversation on the same
 * rail: the project's agent, one bubble above a line, reachable from every
 * workspace in the project because that is what makes it the PROJECT's. The
 * rail stands on one of the two at a time and keeps the other beside it, and a
 * press moves it between them by standing this same host on the other context.
 * Everything worth keeping across that — which agent was open, what was typed,
 * the history already read — lives in the injected repository keyed by the
 * context, so it is all still there on the way back. What the repository does
 * not hold, this wrapper does: whether the panel is out, and what each side was
 * last read to be, so the rail that comes up is the one that went down.
 */
const initialProjectFacts = (context) => ({
  entityId: context.projectAgent?.entityId || (context.kind === "project" ? context.entityId : null) || null,
  name: context.projectAgent?.name || context.projectName || "",
});

export function mountAgentRail(host, context) {
  if (!host) return { dispose() {} };
  context = { ...context };
  // What the rail has learned about the project: its name, and the conversation
  // owner — minted by the press that opens it, never by a render. Held out here
  // so a swap does not ask for either of them again.
  let known = initialProjectFacts(context);
  // The last payload read for each side, kept by the kind it answers for. The
  // rail reads both — the one it stands on and the one beside it — so a swap
  // has what the side it is standing up already is, and hands it over as that
  // mount's first answer. Without it the new rail starts from nothing and
  // paints a workspace full of agents as one that has none until its own read
  // lands.
  const payloads = new Map();
  let live = null;
  // What this machine's workspace list calls the workspace below — a message
  // sent to the project's agent from here names it, and the agent has no other
  // way of knowing where the reader was standing.
  let workspaceName = "";
  const projectSide = (openAgentId = null) => projectAgentContext(context, known, workspaceName, openAgentId);
  // Whether the panel is out belongs to the HOST, not to either conversation:
  // the swap is a re-mount, and a re-mount that read the pin again would shut
  // an unpinned card the reader had open. A press that crosses the line is a
  // press on another conversation's bubble, so it leaves the panel exactly
  // where pressing a bubble below the line leaves it — out.
  // A swap is a press on the other side's bubble, so it names what it selects;
  // the first stand opens on whatever the reader left this rail on.
  const stand = (standing, alongside, { panelOpen = null, selectedKind = null, agentView } = {}) => {
    live?.dispose();
    live = mountRailOnContext(host, {
      ...standing,
      payload: payloads.get(standing.kind) || standing.payload || null,
      alongside: alongside ? { ...alongside, payload: payloads.get(alongside.kind) || null } : null,
      panelOpen,
      selectedKind,
      agentView,
    }, context.projectAgent ? swap : null);
  };
  const swap = {
    learned: (facts) => {
      known = { ...known, ...facts };
    },
    read: (kind, payload) => {
      payloads.set(kind, payload);
    },
    named: (name) => {
      workspaceName = name || workspaceName;
    },
    toProject: (entityId, openAgentId = null, agentView) => {
      known = { ...known, entityId };
      stand(projectSide(openAgentId), workItemContext(context, known),
        { panelOpen: agentView !== "closed", selectedKind: "agent", agentView });
    },
    toWorkItem: (openAgentId, { adding = false } = {}) => {
      stand(workItemContext(context, known, { openAgentId, addingAgent: adding }), projectSide(),
        { panelOpen: true, selectedKind: adding ? "add" : "agent" });
    },
  };
  // The agent a URL named, where one did: the rail comes up on that
  // conversation. It may be the project's — the project's agent is reachable
  // from every workspace in the project — and the side that finds it in its own
  // half of the strip is the side that stands the rail there.
  if (context.projectAgent) stand(workItemContext(context, known, { openAgentId: context.openAgentId || null,
    addingAgent: context.addingAgent === true }), projectSide(), { agentView: context.agentView });
  else stand(context, null, { agentView: context.agentView });
  // The first stand owns this one-shot request. Later retargets and swaps
  // derive from the retained context and must not replay it.
  delete context.secretEnvironmentIntent;
  return {
    retarget(next) {
      if (!live?.canRetarget(next)) return false;
      context = { ...context, ...next, entityId: next.entityId || null,
        workspaceId: next.workspaceId || null, payload: null };
      payloads.clear();
      workspaceName = "";
      const project = context.kind === "workspace" ? projectSide(next.openAgentId) : {
        ...context, entityId: known.entityId, projectAgent: null, alongside: null, pinnedOnly: false, fromWorkspace: null,
      };
      live.retarget({ ...project,
        alongside: context.kind === "workspace" ? workItemContext(context, known) : null }, swap);
      return true;
    },
    setAgentView(next) {
      return live?.setAgentView(next);
    },
    collapse() {
      live?.collapse();
    },
    hostChanged() {
      live?.hostChanged();
    },
    dispose() {
      live?.dispose();
      live = null;
    },
  };
}

/** What a rail knows about the project above it before it has read anything:
 *  whether it was asked for one at all, whether it is the project's own
 *  conversation it is standing on, and the name and owner the swap before this
 *  mount already learned. */
/** The workspace whose page this is, on whichever side of the swap the rail is
 *  standing. */
const pageWorkspaceId = (context, alongside) =>
  [context, alongside].find((side) => side?.kind === "workspace")?.workspaceId || null;

/** The project a rail's agents belong to: the project agent's, else the page's. */
const projectOfRail = (context, projectId) => projectId || context.projectId || null;

function projectAgentState(context) {
  const projectAgent = context.projectAgent || null;
  const standing = !!projectAgent && context.kind === "project";
  return {
    projectAgent,
    standing,
    entityId: (standing ? context.entityId : projectAgent?.entityId) || null,
    name: knownProjectName(context),
    projectId: railProjectId(context),
  };
}

/** The name the view already knew, on a page that has one; the project list
 *  read fills it in where the view mounted before its feed landed. */
const knownProjectName = (context) => context.projectAgent?.name || context.projectName || "";

/** The project this rail is about, on either kind of page: the one above the
 *  work item, or the one whose own page this is. Null on a rail that has
 *  neither — a task's, say — which reads no project at all. */
function railProjectId(context) {
  if (context.projectAgent?.projectId) return context.projectAgent.projectId;
  return context.kind === "project" ? context.projectId || null : null;
}

/** Which conversation the rail was asked to keep beside the one it stands on. */
const alongsideKind = (context) => context.alongside?.kind || "project";

/** What one of a swap's two sides was last read to be, or null for a side
 *  nothing has read yet — a rail standing up for the first time. */
const seedPayload = (side) => side?.payload || null;

/** Whose conversation this mount opens on: the one a link or a bubble named,
 *  even before the agents in hand include it (#245), or the one this rail was
 *  last left on — unless the reader does not watch that one, whose bubble went
 *  when they left it (#105). With a payload already in hand the remembered
 *  choice settles the way a read settles it — while it still exists, else this
 *  side's first. */
const openingAgentId = (context, railView, agents) => {
  if (context.openAgentId) return context.openAgentId;
  const remembered = rememberedAgentId(agents, railView.selectedAgentId());
  return agents.length ? selectAgentId(agents, remembered) : remembered;
};

/** Whether this mount reopened a conversation from memory before this side's
 *  agents were known: the first read that names them says whether the reader
 *  still watches it (#105). */
const reopenedBeforeAgentsKnown = (context, agents, selectedId) =>
  !context.openAgentId && !agents.length && !!selectedId;

function linkedChatSelection({ openAgentId, addingAgent }) {
  if (openAgentId) return { kind: "agent", agentId: openAgentId };
  if (addingAgent) return { kind: "add" };
  return null;
}

/** Which of the rail's one selection this mount opens on (#148): what a swap
 *  pressed, the `+` or the agent a URL named, else a conversation. */
const openingKind = (context) =>
  context.selectedKind || linkedChatSelection(context)?.kind || "agent";

/** Whether the panel comes up on screen.
 *
 *  An unpinned rail has no composer to focus at all — the human just cut this
 *  branch and is about to type into it, so that intent outranks whatever they
 *  left the rail at on the last one, and a URL that names a conversation asks
 *  for the same thing outright. A mount the swap stood here — one of two
 *  conversations changing places in the same panel — is handed the panel it is
 *  taking over instead: the card was already out, and a re-mount is not a
 *  reason to put it away. */
const panelStartsOut = (context, pinned) => context.hosted === true || (context.agentView !== "closed"
  && (context.panelOpen ?? (pinned || context.autofocusComposer === true || Boolean(linkedChatSelection(context)))));

/** The verb that watches a conversation; its opposite unwatches it. */
const WATCH_VERB = "conversation.watch";

/**
 * Whether this rail offers a watch switch, and what it says to begin with.
 *
 * The digest says whether this reader watches, even before the bridge greets.
 * An older bridge can refuse the command when the reader presses the switch.
 */
function watchStateFor(agent) {
  if (!agent) return null;
  return { watching: agentIsWatched(agent), watchers: agent.watchers || 0, pending: false };
}

const linkedGrantsAgent = context => context.agentView === "secrets" ? context.openAgentId : null;

/**
 * Where a rail stands and who shows it. On its own it is the page's: it reads
 * the page's route, writes the page's URL and shows itself. In the conversation
 * host (#1667) those are the host's to answer, so a conversation open over
 * another page leaves that page and its URL alone.
 */
const hostSeamOf = (context) => ({
  hosted: context.hosted === true,
  // The host's panel is always the docked one: there is no card to pin.
  startsDocked: context.hosted === true || panelDocksByDefault(),
  hostShown: () => context.hostShown?.() ?? true,
  placeRoute: () => context.place?.() ?? App.route,
  replacePlace: (place) => (context.replacePlace ?? replaceChatSelection)(place),
  setPlaceView: (agentId, agentView) => (context.setAgentView ?? setChatAgentView)(agentId, agentView),
  openElsewhere: (route) => context.navigateChat?.(route) || go(route),
});

/** The rail standing on ONE of its contexts. `swap` is how it moves to the
 *  other, and is null for a rail that has only one. */
function mountRailOnContext(host, context, swap) {
  const notifyError = spaceErrorNotice();
  // Stood up once the rail's own painters exist (below); until then a panel
  // paint has no limit to say anything about.
  let usageLimitBanner = { sync() {}, dispose() {} };
  const completionTracker = createTaskCompletionTracker();
  const completionToast = mountTaskCompletionToast(host);
  const railContext = createAgentRailContext(context);
  const key = railContext.key;
  const { cacheScope, ownsRepository: ownsChatRepository, repository: chatRepository } = railChatDependencies(context);
  let fromWorkspace = context.fromWorkspace || null;
  const { composerViewingContext } = railStandingPlace(context);
  const {
    isPending,
    projectOptimistic,
    provisionalKey,
    reconcileOptimistic,
    runOptimistic,
    subscribeOptimistic,
  } = chatRepository.optimisticStore();
  const railView = chatRepository.railView(key);
  const selection = context.selection || createAgentSelection();
  // What the side this mount stands on was last read to be, where a swap put
  // this rail here holding it. The strip paints its agents — their unread,
  // their working — on the first frame, and the read under way reconciles.
  let entity = railEntity(seedPayload(context), context.kind);
  let selectedId = openingAgentId(context, railView, entity.agents);
  let selectionFromMemory = reopenedBeforeAgentsKnown(context, entity.agents, selectedId);
  selection.set(selectedId);
  // ---- the project's agent, where the view asked for one --------------------
  // The rail stands on one conversation and keeps the other beside it: the
  // project's when this is the workspace, the workspace's when this is the
  // project. `alongside` is the one it is NOT standing on, read for the bubbles
  // of it the strip carries and for nothing else.
  // Whether the reader hears about this conversation (#65). One switch per
  // mounted rail, because the rail stands on one conversation at a time — a
  // swap to the project's side mounts a rail of its own with its own.
  let watchState = watchStateFor(entity.agents.find((agent) => agent.id === selectedId));
  /** A watch the bridge took, written into the cached row where nothing has
   *  written it since the ask: the strip keeps a watched agent from the answer
   *  on, not from whenever the push behind it lands (#105). The answer is the
   *  device's, not this mount's, so a reader who left before it came still
   *  finds it on return. A retired device's cache is left alone, asked inside
   *  the write itself: a device retired while the write was on its way to
   *  disk still finds nothing written. */
  const callWatch = async (method, params) => {
    const captured = await records.rowWrite(params.entity_id);
    const answer = await chatRepository.currentCall()(method, params);
    const watched = method === WATCH_VERB;
    await records.patchAgentIfUnwritten(captured, params.agent_id,
      (agent) => (cacheScope?.active() ? { ...agent, watched } : null));
    return answer;
  };
  const watchSwitch = createWatchToggle({
    ...watchState,
    entityId: () => context.entityId || entity.entityId || records.entityId(),
    agentId: () => selectedId,
    threadId: () => controllerForAgent(agentOf(selectedId))?.identity.threadId,
    call: callWatch,
    onChange: (next, addressed) => {
      if (!standing() || addressed.agent_id !== selectedId) return;
      watchState = next;
      paintLevelBell();
      // The press moves the open bubble's unwatched mark at once (#105); the
      // row the bridge pushes after the verb is what keeps it there.
      repaintStrip();
    },
    onFailure: (error, addressed) => {
      if (standing() && addressed.agent_id === selectedId) {
        notifyCommandFailure(error, "Could not change watching", WATCH_UNSUPPORTED);
      }
    },
  });
  // When this rail's conversations compact (wire 1.10): what the bridge
  // answered, written into the cached row where nothing has written it since
  // the ask. Written once the menu has finished shutting — the row's watch
  // repaints the menu, and remounting it mid-animation would lose the movement.
  const compactionChoice = createCompactionChoice({
    call: (method, params) => chatRepository.currentCall()(method, params),
    capture: (entityId) => records.rowWrite(entityId),
    write: (captured, agentId, rewrite) => motionSettled().then(() =>
      standing() ? records.patchAgentIfUnwritten(captured, agentId, rewrite) : undefined),
    onFailure: (error) => {
      if (standing()) notifyCommandFailure(error, COMPACTION_REFUSED, COMPACTION_UNSUPPORTED);
    },
    onSaved: (agent) => { if (standing()) notifySuccess(agent.compaction ? COMPACTION_SAVED : "Saved."); },
  });
  let { projectAgent, standing: onProjectAgentRail } = projectAgentState(context);
  const { entityId: knownOwner, name: knownName, projectId } = projectAgentState(context);
  let projectOwner = knownOwner;
  let projectName = knownName;
  let mintingProjectAgent = false;
  // The agent a URL named and this side has not accounted for yet.
  let wantedAgentId = context.openAgentId || null;
  let grantsAgentId = linkedGrantsAgent(context);
  let grantsRosterEmpty = false;
  let alongside = context.alongside && createAgentRailContext(context.alongside);
  let alongsideEntity = railEntity(seedPayload(context.alongside), alongsideKind(context));
  // Docked beside the work, or a card on the strip. The pin is the reader's
  // remembered layout choice; visibility belongs to this visit and never
  // rewrites that choice.
  //
  // In the conversation host (#1667) there is neither: the rail is the host's
  // open panel, shown and hidden by the layout around it, and its place is the
  // host's to keep, so a conversation open over another page leaves that
  // page's URL alone.
  const { hosted, startsDocked, hostShown, placeRoute, replacePlace, setPlaceView, openElsewhere } = hostSeamOf(context);
  let pinned = startsDocked;
  let panelVisible = panelStartsOut(context, pinned);
  let pinChoicePending = false;
  let pinnedKnown = hosted;
  // What the host last said of how the conversation is shown: on screen or
  // not, and which form its header takes in the layout around it.
  const hostMark = () => `${hostShown()}|${context.headerLayout?.() ?? ""}`;
  let hostWas = hostMark();
  // Whether this conversation may hear what the page shows (#1661), and what
  // the tray was last told of it: the page can turn under an open conversation.
  const contextShare = contextShareFor(context, () => entity.projectId || projectOfRail(context, projectId));
  const readWorkspaceName = async (workspaceId) => {
    const address = cacheScope?.address({ entityId: "", kind: "workspaces" });
    const listed = address && await readCached(address);
    const row = listed?.value?.find((workspace) => (workspace.workspace_id || workspace.id) === workspaceId);
    return row && projectVisible(context.deviceId, row.project_id) ? row.name : null;
  };
  const pageWorkspace = pageWorkspaceStamps(context, contextShare, readWorkspaceName);
  /** Where the reader stands, as a message says it: the workspace the route
   *  reached this conversation from, or the one whose page it is shown over. */
  const whereStamp = () => standingStamp(context, fromWorkspace) || pageWorkspace.stamp();
  const restamp = () => composerViewingContext.retarget(whereStamp());
  const namePageWorkspace = () => pageWorkspace.learn()
    .then((named) => { if (named && railReadCurrent()) restamp(); }, () => {});
  const shareMark = () => JSON.stringify([contextShare?.() ?? null, standsOnOwnPage(context), pageWorkspace.id()]);
  let shareWas = shareMark();
  const syncContextShare = () => {
    const mark = shareMark();
    if (mark === shareWas) return;
    shareWas = mark;
    restamp();
    namePageWorkspace();
  };
  // A conversation can be mounted already over a workspace's page.
  restamp();
  namePageWorkspace();
  const panelOut = () => panelVisible;
  let disposed = false;
  // A rail stands until it is disposed, or until the machine it was mounted
  // over is retired under it: that retires the machine's chat repository
  // (core/deviceContexts.js), and a read landing afterwards — its first
  // catalog read, the cached pin choice, a row — is about a scope nothing can
  // be minted in or asked through. It resolves to nothing and paints nothing;
  // the shell stands the route's rail up again over whatever context lands
  // next (core/shell.js).
  const standing = () => !disposed && chatRepository.active;
  const railReadCurrent = () => standing() && cacheScope?.active?.() !== false;
  const pinnedRecord = watchUiState(PINNED_ADDRESS, (saved) => {
    if (hosted || typeof saved?.pinned !== "boolean") return;
    pinned = saved.pinned;
    panelVisible = pinChoicePending ? true : panelStartsOut(context, pinned);
    pinChoicePending = false;
    pinnedKnown = true;
    paint();
  });
  void pinnedRecord.ready.then(() => {
    if (pinnedKnown || !standing()) return;
    pinnedKnown = true;
    paint();
  });
  // What this rail is listening to in the cache: the row it is the rail of, the
  // row of the conversation beside it, and the conversation in the panel.
  // Undefined until the rail has looked: `null` is an answer — this machine
  // holds no row for what the route names — and one the watch has to act on.
  let unwatchAlongsideRow = null;
  let watchedAlongsideId;
  let unwatchThread = null;
  let watchedThreadKey = null;
  let tui = null; // the mounted PTY pane, in TUI mode
  let titleMotion = null;
  const bubbleTooltip = createRailBubbleTooltip();
  const transientThreadCache = createThreadCache();
  let threadCache = transientThreadCache;
  // The rail's one selection (#148): `selectedId` says whose conversation, and
  // this says whether the panel shows it or the `+`'s chooser (left by the send
  // that creates the agent). Every bubble on the strip selects and toggles the
  // same way (`pressBubble`).
  let selectedKind = openingKind(context);
  const addingAgent = () => selectedKind === "add";
  let resettingConversation = null;
  let resetSupported = false;
  const resetSupportAddress = conversationResetSupportAddress(context.deviceId);
  const readResetSupport = async () => {
    const record = await readCached(resetSupportAddress);
    if (!standing()) return;
    resetSupported = record?.value?.supported === true;
    paintSurfaceMenu();
  };
  const unwatchResetSupport = subscribeCache(resetSupportAddress, () => void readResetSupport());
  void readResetSupport();
  const unwatchMethods = onDeviceMethodSupportChanged((deviceId) => {
    if (deviceId === context.deviceId) paintSurfaceMenu();
  });
  void readDeviceMethodSupport(context.deviceId);
  let threadAgentId = null; // whose conversation the cache holds
  let loadingOlderItems = false; // a walk of older pages is in flight
  let openingVisit = { fillAsked: false }; // one stay in a conversation: whether it has read to fill a short timeline
  let olderItemsAwaitingPaint = false;
  let activityRuns = null; // the open runs of the conversation in the panel
  let activityRunsFor = null; // whose conversation those runs belong to
  let unreadFrom = null; // where the unread line stands in that conversation
  const unreadMarkers = new Map();
  let unreadMarker = null;
  const chatLanding = createOpeningPosition((body) => reportAfterLanding(body), () => paintChat());
  let cancelHistory;
  let unreadPill;
  let liveCursor = null;
  let previewVisit = 0;
  const leaveUnreadMarker = () => {
    previewVisit += 1;
    cancelHistory?.();
    chatLanding.reset();
    unreadMarker?.leave();
    unreadFrom = null;
    liveCursor = null;
  };
  let readReporter = createChatReadReporter();
  let paintedChat = null; // what the timeline in the panel was drawn from
  let paintedChatContent = null; // drawn rows, including same-cursor edits
  let paintedChatItemCount = 0;
  let paintedDigests = []; // the run totals that timeline was drawn with
  let paintedThreadItems = []; // held rows behind those totals, before detail filtering
  let paintedEntryKeyOf = () => null; // which of its entries draws a sequence
  // How much of the held conversation the timeline draws (#158): the newest
  // entries, and more as the reader asks for them.
  const timelineSlice = createTimelineSlice();
  let seededSurfaces = null;
  const chatOwnership = createRailChatOwnership(chatRepository, key, () => entity, {
    metadataCache: context.secretMetadataCache,
    projectId: projectOfRail(context, projectId),
  });
  // An optimistic agent is the provisional controller gaining a visible card,
  // not a second conversation. Keep its draft, pending sends, and eventual
  // resolved identity on the controller that created it.
  const controllerForAgent = (agent) => isProvisionalKey(agent?.id) ? null : chatOwnership.controllerFor(agent);
  const provisionalController = () => chatOwnership.provisional();

  const cacheIdentity = () => {
    if (!standing()) return null;
    const addressed = addressedCacheIdentity({
      cacheScope,
      context,
      railEntityId: entity.entityId || records.entityId(),
      selectedId,
      controller: controllerForAgent(agentOf(selectedId)),
    });
    if (!addressed) return null;
    return {
      ...addressed,
      unreadAfter: unreadPageCursor(agentOf(selectedId)),
      surfaceSessionGeneration: surfaceSessionGeneration(agentOf(selectedId)?.surface_session_generation),
    };
  };

  let conversationCache = null;
  let conversationCacheKey = null;
  let conversationCacheOpening = null;
  let conversationIncarnation = null;
  let retainedConversationWindow = null;
  let conversationOpening = 0;
  const conversationReadAdmissions = new Map();
  // Until the rail has read its row it does not know who holds the
  // conversation: the roster names the controller, and the controller the
  // record. Asking the bridge waits for the roster, or the same conversation
  // is asked for twice, once by each name; so does drawing it
  // (`readerPlaceUnknown`).
  let rosterRead = false;
  let readWithheld = false;
  const readWaitsForRoster = () => {
    readWithheld = !rosterRead;
    return readWithheld;
  };
  const rosterWasRead = () => {
    rosterRead = true;
    if (readWithheld) threadAgentId = null;
    readWithheld = false;
  };
  const conversationSeedPromises = new WeakMap();

  const createBoundConversationCache = () => {
    const boundThreadCache = threadCache;
    const boundConversation = createConversationCache({
      addressOf: cacheIdentity,
      threadCache: {
        ...boundThreadCache,
        seedWindow: (record) => {
          if (standing() && boundConversation === conversationCache) rememberConversationIncarnation(record, cacheIdentity(), boundConversation.address());
          return boundThreadCache.seedWindow(record);
        },
      },
      onThreadSeeded: (seededFor) => {
        if (!standing() || (lazyViewReadsEnabled(context.deviceId) && boundThreadCache !== threadCache)) return;
        retainedConversationWindow = null;
        threadAgentId = seededFor;
        // Edits and local delivery changes can keep the same cursor/count.
        // Compare only the drawn tail, preserving the unchanged-record fast path.
        if (paintedChat !== null && loadedConversationItems().length === paintedChatItemCount
          && paintedChatContent !== drawnChatContent()) paintedChat = null;
        paintChat();
        // The line above the composer is drawn from the conversation too — what
        // the agent is doing, and what started it — so a window arriving moves
        // it as much as it moves the timeline.
        paintRailStatus();
      },
      onSurfacesSeeded: (seen) => {
        if (!standing()) return;
        seededSurfaces = {
          surfaces: surfacesAfterGrace(seen.surfaces, seen.at, Date.now()),
          generation: seen.generation,
          at: seen.at,
        };
        syncSurfaces();
        paintSurfaceMenu();
      },
    });
    return boundConversation;
  };

  const retainConversationWindow = (address, key, priorKey, held, opening) =>
    lazyViewReadsEnabled(context.deviceId) && sameConversationOpening(opening, context.deviceId)
      && (key === priorKey || priorKey === `${threadAddressKey(address)}:`) ? held : null;

  const bindConversationCache = () => {
    const controller = controllerForAgent(agentOf(selectedId));
    const wantedThreadCache = controller?.history.threadCache || transientThreadCache;
    if (conversationCache && threadCache === wantedThreadCache) return conversationCache;
    const held = threadCache.readWindow() || retainedConversationWindow;
    const priorKey = conversationCacheKey;
    const priorOpening = conversationCacheOpening;
    // Roster hydration can replace the transient reader with the canonical
    // history at the same address. Its subscription must follow that reader.
    unwatchThread?.();
    unwatchThread = null;
    watchedThreadKey = null;
    threadCache = wantedThreadCache;
    threadAgentId = null;
    paintedChat = null;
    conversationCache = createBoundConversationCache();
    conversationCacheKey = conversationGenerationKey(conversationCache.address());
    // An unversioned cache cannot certify the roster's ID. Keep its paint
    // across this same-opening handoff, without relabelling it or sharing the
    // unknown and known admissions. A known A never carries over into B.
    retainedConversationWindow = retainConversationWindow(conversationCache.address(), conversationCacheKey, priorKey, held, priorOpening);
    conversationCacheOpening = conversationOpeningOwner(context.deviceId);
    seededSurfaces = null;
    return conversationCache;
  };

  const resetConversationCache = () => {
    conversationCache = null;
    conversationCacheKey = null;
    conversationCacheOpening = null;
    retainedConversationWindow = null;
    seededSurfaces = null;
    olderItemsAwaitingPaint = false;
  };
  let adopting = null;
  let catalog = null; // models.list, once it lands: the harnesses and their models
  // settings.get's `project_agent`, on a project's rail: what this machine says
  // a new project agent starts on. Null off a project's rail and until the
  // machine answers.
  let projectAgentSetting = null;
  let creating = null;
  let ensuringConversation = null;
  const faces = new Map();
  let agentlessOnce = false; // an answer that lost the agents, waiting to be repeated
  let feedRow = null; // this work item's row off the shared feed, for the pinned status line
  /** This machine's whole view of the feed, which is how an agent of ANOTHER
   *  workspace gets a name: a tracking notice is about somebody else's act
   *  (core/trackerNotice.js), so the row this rail stands on is not enough. */
  let feedView = null;
  /** The workspaces of this machine the bridge would refuse a new agent in, off
   *  the same cached list. The status is the workspace's, so neither its
   *  conversation's row nor the entity read off that row carries it. */
  let blockedWorkspaces = new Set();
  const takesNewAgent = (workspaceId) => !blockedWorkspaces.has(workspaceId);
  const pageTakesNewAgent = () => takesNewAgent(pageWorkspaceId(context, alongside));
  let statusTicker = null;
  let threadTimeWatcher = null;
  // One-shot: the composer steals focus the first time it paints, then never
  // again — a poll rebuilding the panel later (a new agent, a mode switch)
  // must not keep yanking focus back while the human is doing something else.
  let autofocusComposerPending = context.autofocusComposer === true;
  // The pinned box's controllers: the send, for the one thing on it a poll can
  // move — which shape it is wearing — and the model menu on the other side of
  // the row. Null whenever the panel is not showing the conversation.
  let composerControl = null;
  let replyComposer = null;
  // The composer of an agent the rail has not read yet, and the caret it was
  // left with. Nothing that reaches a conversation may see it, so it is never
  // `composerControl`.
  let awaitedComposer = null;
  let awaitedCaret = null;
  let disposeComposerClearance = null;
  let composerModelMenu = null;
  const disposeComposerModelMenu = () => composerModelMenu?.dispose();
  let composerController = null;
  let composerSecrets = null;
  let secretMetadata = [];
  let secretEnvironmentId = null;
  let secretEnvironmentIntent = context.secretEnvironmentIntent;
  let unsubscribeComposerController = null;
  let surfacesBlock = null;
  let observationBlock = null;
  let tasksBlock = null;
  // Who made whom among the project's agents (#216), off the cached rows: the
  // Build agents in an agent's Agents panel, and the rollup that counts an
  // agent running while one of them runs. Read for the rail's whole life,
  // because the strip's dots wear the rollup whether the panel is out or not.
  const lineageProjectId = projectOfRail(context, projectId);
  const lineage = mountAgentLineage({
    deviceId: context.deviceId,
    projectId: lineageProjectId,
    onChanged: () => lineageMoved(),
  });
  const withRollups = (agents) => agents.map(lineage.decorate);
  let surfaceOverlay = null; // the surface a menu option opened, over the panel

  const secretMetadataSignature = () => secretMetadata
    .map((entry) => `${entry.secret_id}:${entry.revision}:${entry.status}`).sort().join(",");

  const secretMetadataBinding = createSecretMetadataBinding({
    cache: context.secretMetadataCache,
    onPublish: (next) => {
      if (JSON.stringify(next) === JSON.stringify(secretMetadata)) return;
      secretMetadata = next;
      paintedChat = null;
      paintChat();
    },
  });

  const releaseSecretMetadata = () => {
    secretMetadataBinding.release();
    secretMetadata = [];
  };

  const bindSecretMetadata = (controller) => {
    releaseSecretMetadata();
    void secretEnvironmentContext.refresh();
    const projectIdForSecrets = entity.projectId || projectOfRail(context, projectId);
    const identity = controller?.identity;
    if (!context.secretMetadataCache || typeof context.secretMetadataCache.read !== "function"
      || typeof context.secretMetadataCache.subscribe !== "function" || !projectIdForSecrets || !identity?.threadId) return;
    const scopes = [
      { projectId: projectIdForSecrets },
      { projectId: projectIdForSecrets, ownerId: identity.entityId, agentId: identity.agentId,
        conversationId: identity.conversationId, generation: identity.threadId, draftId: identity.draftId || null },
    ];
    secretMetadataBinding.bind(withEnvironmentSecretScope(scopes, secretEnvironmentId));
  };
  const secretEnvironmentContext = watchSecretEnvironment({ deviceId: context.deviceId,
    enabled: Boolean(context.secretMetadataCache),
    projectId: () => entity.projectId || projectId,
    onChange: environmentId => {
      if (environmentId === secretEnvironmentId) return;
      secretEnvironmentId = environmentId;
      bindSecretMetadata(composerController);
      openEnvironmentSecretIntent();
    },
  });
  const openEnvironmentSecretIntent = () => {
    if (!secretEnvironmentIntent || secretEnvironmentIntent !== secretEnvironmentId || !composerSecrets) return;
    secretEnvironmentIntent = null;
    composerSecrets.open({ scope: "environment" });
  };
  let closeSurfaceMenu = null; // shuts the head's ⋯, and with it its outside-press watch
  let levelBell = null; // the head's bell, mounted anew with each head
  let panelMotion = null;

  const agentIdOf = (agent) => agent.id;

  const openConversation = (agentId) => {
    if (selectedId === (agentId || null)) conversationOpening += 1;
    chooseAgent(agentId, { recordRoute: true });
    resetConversationCache();
    // Let threadWindow bind the selected controller's canonical history before
    // reading. Marking the new id here would make it keep the old cache.
    threadAgentId = null;
  };
  const pendingAgentsScope = () => `${chatRepository.scopeKey}:agents:${key}`;
  const pendingThreadScope = (agentId, threadId = controllerForAgent(agentOf(agentId))?.identity.threadId) =>
    `${chatRepository.scopeKey}:thread:${key}:${agentId || ""}${threadId ? `:${threadId}` : ""}`;
  const rosterOwner = () => ({ deviceId: context.deviceId, entityId: entity.entityId });
  const withPendingChanges = (agents) => projectOptimistic(pendingAgentsScope(), agents, { keyOf: agentIdOf });
  /** The roster, with the agents this client just made and its pending changes. */
  const visibleAgents = () => withPendingChanges(withCreatedAgents(rosterOwner(), entity.agents));

  const agentOf = (id) => visibleAgents().find((agent) => agent.id === id) || null;
  /** The agents as the strip carries them (#105): the open one watched as its
   *  switch says, which moves under the press before the row does. */
  const stripAgents = () => visibleAgents().map((agent) => {
    if (agent.id !== selectedId) return agent;
    if (keepsAlerts(context.deviceId)) return atShownLevel(agent);
    return watchState ? { ...agent, watched: watchState.watching } : agent;
  });
  const onDevice = followDeviceLevels(context.deviceId, () => paintLevelBell());
  /** The address shared by the Inbox pin and notification level. */
  const agentPlace = (agent) => (agent && entity.entityId ? {
    deviceId: context.deviceId, entityId: entity.entityId, agentId: agent.id,
    workspaceId: context.kind === "project" ? null : entity.entityId,
    threadId: controllerForAgent(agent)?.identity.threadId,
  } : null);
  const levelPlace = (agent) => keepsAlerts(context.deviceId) ? agentPlace(agent) : null;
  const atShownLevel = (agent) => {
    const level = shownLevel({ deviceId: context.deviceId, agentId: agent.id }, agent);
    return { ...agent, level, watched: level !== "muted" };
  };
  /** An agent chosen by name that the roster does not list yet (#245). */
  const awaitedAgent = createAwaitedAgent({
    onMissing: () => void requestRoster(),
    onExpired: () => {
      settleSelection();
      paint();
    },
  });
  awaitedAgent.expect(context.openAgentId, entity.agents);
  /** A choice the reader made is awaited like a link. Any other ends the wait,
   *  and an agent still being made has no id a roster could name. */
  const awaitChosen = (agentId, chosenByReader) =>
    awaitedAgent.expect(chosenByReader && !isProvisionalKey(agentId) ? agentId : null, entity.agents);
  /** The conversation a read settles on: the one open while it still exists or
   *  is still awaited, else the first watched. One reopened from memory before
   *  the agents were known is dropped here if the reader does not watch it. */
  const settleSelection = () => {
    const agents = visibleAgents();
    // An agent this client made is on screen and still awaited: only the roster
    // naming it ends the wait, or it could be lost to a late, older read.
    if (awaitedAgent.holds({ roster: entity.agents, shown: withPendingChanges(entity.agents) })) {
      syncWatchFromAgent();
      return;
    }
    const wanted = selectionFromMemory ? rememberedAgentId(agents, selectedId) : selectedId;
    if (agents.length) selectionFromMemory = false;
    const target = agents.some((agent) => agent.id === wanted) ? wanted : entity.pinnedAgentId || wanted;
    chooseAgent(selectAgentId(agents, target));
  };
  const syncWatchFromAgent = () => {
    const current = watchStateFor(agentOf(selectedId));
    if (current) watchSwitch.settle(current);
    else watchState = null;
  };
  /** Which kind of selection the panel shows, remembered with the rail's view
   *  so a remount comes back to it (#148). */
  const selectKind = (kind) => {
    selectedKind = kind;
  };
  /** Open this agent's conversation, and tell everything else on screen: the
   *  bubble strip is the selector for the whole work item, not just the rail. */
  const chooseAgent = (id, { recordRoute = false } = {}) => {
    const agentId = id || null;
    if (selectedId !== agentId) {
      leaveUnreadMarker();
      conversationOpening += 1;
      awaitChosen(agentId, recordRoute);
    }
    selectedId = agentId;
    syncWatchFromAgent();
    railView.chooseAgent(selectedId);
    if (!isProvisionalKey(selectedId)) {
      if (recordRoute && selectedKind === "agent") recordRailSelection("agent", selectedId);
      const addressed = controllerForAgent(agentOf(selectedId));
      selection.set(addressed?.identity.agentId || selectedId);
    }
  };
  const controllerInFocus = () => controllerForAgent(agentInFocus()) || provisionalController();
  const conversationKey = (controller = controllerInFocus()) => {
    return `${controller.identity.entityId || key}:${controller.identity.agentId || controller.identity.draftId || AGENT_NOT_YET_BORN}${controller.identity.threadId ? `:${controller.identity.threadId}` : ""}`;
  };

  /** Where the detail switches are remembered: the conversation's own id, or —
   *  for an agent that has not been born yet, and so has no conversation to
   *  have an id — the key its draft is held under, which the real id replaces
   *  the moment the daemon answers with one. */
  const conversationDetailId = (controller = controllerInFocus()) =>
    controller.identity.conversationId || conversationKey(controller);

  /** How much of each conversation this panel has been asked to draw.
   *
   *  Held as well as stored, because the toggle has to take effect on the press
   *  rather than on whatever tick reads storage next — and because the rail
   *  moves between conversations without being torn down, so one variable
   *  would carry the last conversation's choice into the next one.
   */
  const chosenDetails = new Map();
  const detailRecords = new Map();

  const detailRecord = (id) => {
    if (detailRecords.has(id)) return detailRecords.get(id);
    const address = uiAddress({
      deviceId: cacheScope?.deviceId || "",
      entityId: entity.entityId || "",
      view: "thread",
      kind: "filter",
      sub: id,
    });
    const record = watchUiState(address, (saved) => {
      const detail = detailFromRecord(saved);
      if (!detail) return;
      chosenDetails.set(id, detail);
      paintChat();
      paintSurfaceMenu();
    });
    detailRecords.set(id, record);
    return record;
  };

  const conversationDetail = () => {
    const id = conversationDetailId();
    if (!chosenDetails.has(id)) chosenDetails.set(id, defaultDetail(entity.kind));
    detailRecord(id);
    return chosenDetails.get(id);
  };

  // ---- the agent that does not exist yet -------------------------------------

  const creatable = () => creatableCatalog(catalog || {});

  // Only a selected preference can name a native harness absent from this
  // device. Show why that choice is unavailable until another is picked.
  const pickerProviders = (chosen) => {
    const offered = creatable();
    const saved = catalogForProvider(offered, chosen);
    if (saved.unavailableReason && !offered.providers.includes(saved)) return [...offered.providers, saved];
    return offered.providers;
  };

  /** What the first send on this work item will create: whatever the human has
   *  said here, over the account's default harness until a card is pressed —
   *  and clamped onto what is actually offered, so a choice held from before
   *  the account moved its default highlights a card rather than none.
   *  Resolved once, so the cards, the composer's menu and the `agent.add`
   *  params cannot disagree. */
  const newAgentChoice = () => {
    if (resettingConversation) return resettingConversation.choice;
    const held = provisionalController().choice();
    const said = held.provider
      ? { provider: held.provider, model: held.requestedModel, effort: held.effort }
      : NO_AGENT_CHOICE;
    return { ...said, provider: chosenProviderId(creatable(), said) };
  };
  const writeNewAgentChoice = (next) => {
    if (resettingConversation) {
      resettingConversation.choice = next;
      syncComposer();
    }
    else provisionalController().setProvisionalChoice(next);
  };

  /** The account-wide name of the workspace this rail stands in, or null
   *  outside one: a workspace's own agent defaults (core/workspaceDefaults.js)
   *  layer over the account's, and only a rail inside one has any to layer. */
  const railWorkspaceKey = () =>
    railContext.kind === "workspace" ? workspaceKey(railContext.deviceId, railContext.workspaceId) : null;

  /** Which preference a new agent leads with: the project's initial coordinator
   *  uses the DEVICE's project-agent setting (core/projectAgentSetting.js).
   *  Source-writing project workers use account defaults; named workspace
   *  agents layer that workspace's slot over the account's. The coordinator
   *  talks about the project and retains its separate device preference. */
  const onProjectRail = () => railContext.kind === "project";
  const deviceProjectAgent = () => projectAgentSetting || NO_AGENT_CHOICE;
  const workerCreationNotice = () => entity.kind === "project" && entity.pinnedAgentId
    ? '<p class="sub rail-worker-notice">Works in the original project sources. Files, Git index and current branch are shared with you and other project workers.</p>' : "";
  const newAgentDefaults = (catalogOffered) =>
    onProjectRail() && !entity.pinnedAgentId
      ? deviceProjectAgent()
      : agentDefaultsInWorkspace(railWorkspaceKey(), catalogOffered);
  /** The same, for a harness the human has just pressed. A model belongs to its
   *  harness, so the device's model travels only onto the harness the device
   *  named; any other leads with that harness's own default. */
  const newAgentDefaultsFor = (providerId) =>
    onProjectRail() && !entity.pinnedAgentId
      ? { ...(deviceProjectAgent().provider === providerId ? deviceProjectAgent() : NO_AGENT_CHOICE), provider: providerId }
      : agentDefaultsForWorkspace(railWorkspaceKey(), providerId);

  const seedNewAgentDefaults = () => {
    if (!catalog || provisionalController().choice().provider) return;
    // A late catalog seeds the new-agent form, never an open conversation reset.
    provisionalController().setProvisionalChoice(clampStoredAgentChoice(catalog, newAgentDefaults(catalog)));
  };

  /** That choice as `agent.add` params: empties omitted, so the harness's own
   *  default stands where nothing was said. */
  const newAgentParams = (choice = newAgentChoice()) => {
    const params = agentChoiceParams(catalog, choice);
    // Omitted when the reader typed nothing, so the bridge's own rule stands:
    // an unnamed agent is asked to name itself the first time it is written to.
    const name = newAgentName();
    return {
      ...params,
      ...(name ? { name } : {}),
      // Omitted when the reader chose no role, so the device default stands
      // rather than being spelled out here.
      ...(choice.role ? { role: choice.role } : {}),
      ...levelParam(context.deviceId, choice.level),
    };
  };

  /** What the reader said this agent is for. Kept beside the name, and for the
   *  same reason: it belongs to the one agent about to be made. */
  let pendingWork = { role: "", level: STARTING_LEVEL };
  const newAgentWork = () => pendingWork;
  const writeNewAgentWork = (field, value) => {
    pendingWork = { ...pendingWork, [field]: String(value || "") };
  };

  /** What the machine says its models are for, for creation and the preview. It
   *  rides the catalog (`models.list`), which this rail already reads, so the
   *  preview costs no call of its own — and a rail opening a cached
   *  conversation still asks the bridge for nothing but that. */
  const roleModelsOf = (offered) => (Array.isArray(offered?.role_models) ? offered.role_models : []);

  const selectAgentRole = (role) => {
    writeNewAgentWork("role", role);
    const row = role && modelForRole(roleModelsOf(catalog), role);
    const choice = row
      ? creationChoice({ provider: row.provider || catalog.default_provider, model: row.model, effort: row.effort || "" })
      : newAgentDefaults(catalog);
    writeNewAgentChoice(clampStoredAgentChoice(catalog, choice));
    paintChat();
  };

  /** What the reader typed into the new-agent name field, if anything. Kept on
   *  the rail rather than in the choice, because it belongs to the one agent
   *  about to be made and not to the harness that will run it. */
  let pendingAgentName = "";
  const newAgentName = () => normalizedAgentName(pendingAgentName);

  /** Stop a send whose agent could not take the name typed for it, before the
   *  message leaves the composer. */
  const assertNewAgentName = () => {
    const refusal = agentNameRefusal(pendingAgentName);
    if (!refusal) return;
    host.querySelector("[data-new-agent-name]")?.focus();
    throw new Error(`Agent name: ${refusal}`);
  };

  /** The adopting caller for a checkout Build owns nothing in — an external
   *  worktree, which is the only kind there is to adopt.
   *
   *  A view whose other surfaces can adopt too owns the adopter and hands it
   *  down (`context.adopting`), so the rail and the Changes review claim the
   *  checkout once between them. Standing alone, the rail makes its own once
   *  the payload says which checkout it is, and keeps it — it holds the run it
   *  mints. */
  const adoptingCall = (call, checkout) => {
    if (context.adopting) return context.adopting() || null;
    if (!adopting && checkout.projectId && checkout.worktreeId) {
      adopting = createAdoptingCall(call, checkout.projectId, checkout.worktreeId);
    }
    return adopting;
  };

  // ---- the pinned status line ------------------------------------------------

  /// The route the shared feed's rows are keyed by — the same identity
  /// core/toolbarModel.js's `toolbarIdentity` reads for the toolbar's own
  /// jump menu, matched here to find this work item's row.
  const feedRoute = () => railContext.feedRoute();

  const loadedConversationItems = () => {
    const window = threadCache.readWindow();
    return (window && window.items) || [];
  };

  const statusRow = () => host.querySelector(`#${RAIL_STATUS_ID}`);

  const showRowIfPopulated = () => {
    const row = statusRow();
    if (!row) return;
    const lead = row.querySelector(`#${RAIL_STATUS_LEAD_ID}`);
    const git = row.querySelector(`#${RAIL_STATUS_GIT_ID}`);
    if (!lead.hidden || gitTickerFor(git).populated()) reveal(row, { axis: "height" });
    else hide(row, { axis: "height" });
  };

  const paintRailStatus = () => {
    if (!panelVisible || !standing()) return;
    const row = statusRow();
    if (!row) return;
    const openAgentLabel = providerLabel((agentOf(selectedId) || {}).provider);
    const status = railWorkStatus(feedRow, Date.now(), loadedConversationItems(), openAgentLabel, lineage.decorate(agentInFocus()));
    paintRuntime(host.querySelector(`#${RAIL_RUNTIME_ID}`), status);
    paintStatusLead(row.querySelector(`#${RAIL_STATUS_LEAD_ID}`), status);
    paintStatusGit(row.querySelector(`#${RAIL_STATUS_GIT_ID}`), status).then(showRowIfPopulated);
    showRowIfPopulated();
    motionSettled().then(showRowIfPopulated);
  };

  const unsubscribePending = subscribeOptimistic(pendingAgentsScope(), () => paint());

  // ---- reading the work item ------------------------------------------------
  //
  // From the cache and nothing else, for every kind of work item the board
  // writes a row for. The row this rail is the rail of carries its agents — who
  // they are, what they are doing, what they have observed — and the sync layer
  // keeps that row current from the board's pushes. So the strip and the panel
  // paint on the first frame, from disk, and move when the record moves rather
  // than when a poll comes back. Which record that is, and hearing it move, is
  // core/railWorkItem.js.

  const records = createRailWorkItem({
    context,
    railContext,
    cacheScope,
    callFor: () => chatRepository.currentCall(),
    named: (name) => swap?.named(name),
    standOn: (row) => standOnRow(row),
    reread: () => refresh(),
    // The paint fingerprint is over the conversation, and the conversation did
    // not move — only what its file chips are addressed against did.
    redrawConversation: () => {
      paintedChat = null;
      paintChat();
    },
    alive: standing,
  });

  const workspaceNameFor = (workspaceId) =>
    workspaceDisplayName(feedView?.workspaces?.find((workspace) =>
      (workspace.workspace_id || workspace.id) === workspaceId), workspaceId || "Workspace");
  /// Where the conversation in focus is, for its head:
  /// its scope, breadcrumb and the page it opens on (#1664).
  const headPlace = (agent) => chatHeadPlace({
    hosted,
    kind: entity.kind,
    deviceId: context.deviceId ?? null,
    projectId: entity.projectId || context.projectId,
    workspaceId: context.workspaceId,
    projectName: projectName || knownProjectName(context),
    workspaceName: workspaceNameFor(context.workspaceId),
    agentId: agent?.id,
  });
  const answerLostTheAgents = (answered) => {
    // An optimistic first agent can be visible before the cached owner is known.
    if (answered.agents.length || !entity.entityId || !visibleAgents().length || agentlessOnce) return false;
    agentlessOnce = true;
    return true;
  };

  const showTaskCompletions = (agents) => {
    completionTracker.forgetMissing(agents.map((agent) => agent.id));
    for (const agent of agents) {
      const completions = completionTracker.observe(agent);
      if (completions.length) completionToast.show(agent.id, completions.map((task) => task.title));
    }
  };

  /// The row as the rail reads it: the work item the board pushed, widened by
  /// what only the workspace list knows — the sources the workspace is mounted
  /// out of, and so the branch it is on.
  const rowAsRead = (row) => {
    const sources = records.sources();
    return context.kind === "workspace" && sources.length ? { ...row, directories: sources } : row;
  };

  /// What the row says, taken up by the rail: the agents on the strip, whose
  /// conversation is open, and the controllers behind them.
  const standOnRow = (pushed) => {
    const row = rowAsRead(pushed);
    const answered = railEntity(row, context.kind);
    rosterWasRead();
    grantsRosterEmpty = answered.agents.length === 0;
    if (answerLostTheAgents(answered)) {
      // The chat retains its last frame through a transient empty roster.
      // The grant view loses membership as soon as that roster is observed.
      if (panelOut()) syncChatSecretGrants();
      return;
    }
    // A start that never reached a harness is answered here and nowhere else:
    // the daemon replied to the press long before the spawn, so the row is the
    // first word about it.
    for (const failed of startFailuresLearned(entity.agents, answered.agents)) {
      notifyError("Could not start the agent", agentStartFailure(failed));
    }
    agentlessOnce = false;
    entity = answered;
    lineage.start();
    keepForSwap(context.kind, row);
    for (const agent of answered.agents) controllerForAgent(agent);
    reconcileOptimistic(pendingAgentsScope(), answered.agents, { keyOf: agentIdOf });
    settleCreatedAgents(rosterOwner(), answered.agents);
    settleSelection();
    controllerForAgent(agentOf(selectedId))?.reconcileUncertain().then(syncChatRecovery);
    paint();
    showTaskCompletions(answered.agents);
  };

  /// The record holds no row for this rail: nobody else will name the
  /// conversation or say where its reader left off, so what the rail was
  /// waiting to ask and to draw is asked and drawn now.
  const answerWithoutRow = () => {
    if (rosterRead) return;
    rosterWasRead();
    paintChat();
    if (panelOut()) syncChatSecretGrants();
  };

  // The route lookup names the owner independently of the roster and the
  // conversation alongside. The first send can share this cache read.
  let workItemRoute = null;
  let readingWorkItemRoute = null;
  const readWorkItemRoute = () => {
    readingWorkItemRoute ??= records.routeEntryFor(railContext).then((entry) => {
      workItemRoute = entry;
      return entry;
    }, () => workItemRoute).finally(() => { readingWorkItemRoute = null; });
    return readingWorkItemRoute;
  };

  /// The rail's own work item, read again. Called on mount, whenever the record
  /// moves, and after a mutation this rail made — a verb answers before the push
  /// that says what it did, and the record is where that lands.
  const refresh = async () => {
    const entityId = (await readWorkItemRoute())?.entityId || null;
    if (!railReadCurrent()) return;
    const ownerChanged = records.entityId() !== entityId;
    records.watch(entityId);
    // A workspace's cached list can name its conversation owner before the
    // cached work-item row carrying the roster arrives. The first panel paint
    // already attempted the remembered conversation without that owner; point
    // the cache reader at it again now that its address is complete.
    if (ownerChanged) {
      resetConversationCache();
      threadAgentId = null;
      rosterRead = false;
    }
    paintChat();
    const row = await records.read(entityId);
    if (!railReadCurrent()) return;
    if (row) standOnRow(row);
    else answerWithoutRow();
    await refreshAlongside();
  };

  /// Stop listening to the cache: this rail's row and the list under it, the
  /// row of the conversation beside it, and the conversation in the panel.
  const unwatchCache = () => {
    records.unwatch();
    unwatchAlongsideRow?.();
    unwatchAlongsideRow = null;
    unwatchThread?.();
    unwatchThread = null;
  };

  // ---- the conversation beside this one -------------------------------------

  /// What this rail has just read, for the mount that holds its two contexts to
  /// keep: the other side of a swap is stood up on it, so the strip it paints
  /// says what this side is doing rather than starting again from nothing.
  const keepForSwap = (kind, payload) => swap?.read(kind, payload);

  /// What the rail has just learned about the project. Told to the mount that
  /// holds this rail's two contexts, so a swap in either direction starts from
  /// it rather than asking again.
  const learnProjectFacts = ({ entityId, name }) => {
    projectName = name || projectName;
    if (entityId && projectOwner !== entityId) {
      projectOwner = entityId;
      if (context.alongside?.kind === "project") {
        alongside = createAgentRailContext({ ...context.alongside, entityId });
      }
    }
    swap?.learned({ ...(projectOwner ? { entityId: projectOwner } : {}), name: projectName });
  };

  const paintProjectFacts = (row) => {
    const name = row.name || projectName;
    const owner = projectAgent && !projectOwner ? row.entity_id || row.run_id : null;
    if (name === projectName && !owner) return;
    const needsAlongside = owner || (projectAgent && !projectName);
    learnProjectFacts({ entityId: owner, name });
    paint();
    if (needsAlongside) void refreshAlongside();
  };

  // A project list can arrive or rename a project while its chat is open.
  // It also names the project conversation beside a workspace once it exists.
  const followProjectList = () => {
    const address = projectId && cacheScope?.address({ entityId: "", kind: PROJECTS_RECORD_KIND });
    if (!address) return null;
    let revision = 0;
    const read = async () => {
      const began = ++revision;
      const listed = (await readCached(address))?.value;
      if (!railReadCurrent() || began !== revision) return;
      const row = listed?.find((project) => project.project_id === projectId);
      if (row) paintProjectFacts(row);
    };
    const stop = subscribeCache(address, () => void read());
    void read();
    return stop;
  };

  /// What this machine says a new project agent starts on, asked once and only
  /// where it is spent: the rail standing on a project's conversation. A rail
  /// on a work item never mints a project agent, so it never asks.
  ///
  /// A refusal reads as no preference, which is what a machine that will not
  /// answer offers — the catalog's own default harness then stands, exactly as
  /// it does for a device that has chosen nothing.
  const readProjectAgentSetting = async () => {
    if (!onProjectRail() || !standing()) return null;
    const call = chatRepository.currentCall();
    const settings = await call("settings.get", {}).catch(() => null);
    return settings && projectAgentChoiceOf(settings);
  };

  /// The conversation this rail is not standing on — the project's from a
  /// workspace, the workspace's from inside the project's — for what its
  /// bubbles say. Its row, out of the same cache this rail's own comes from.
  /// There is nothing to read while the project has no owner: that bubble says
  /// how to start one instead, which is not a read.
  const refreshWorkspaceStamp = async (captured) => {
    if (captured.kind !== "workspace") return;
    const name = await readWorkspaceName(captured.workspaceId);
    if (!railReadCurrent() || captured !== alongside) return;
    fromWorkspace = workspaceStamp(captured, name);
    restamp();
  };

  const refreshAlongside = async () => {
    const captured = alongside;
    const current = () => railReadCurrent() && captured === alongside;
    if (!current() || !captured || (captured.kind === "project" && !projectOwner)) return;
    const entityId = await records.entityIdFor(captured);
    if (!current()) return;
    watchAlongsideRow(entityId);
    await refreshWorkspaceStamp(captured);
    if (!current()) return;
    // A row this device does not hold leaves the strip saying what it said: a
    // bubble that blanks because one record is cold is worse than one behind.
    const row = await records.cachedRow(entityId);
    if (!current() || !row) return;
    alongsideEntity = railEntity(row, captured.kind);
    keepForSwap(alongside.kind, row);
    paint();
    standOnNamedConversation();
  };

  /// Hear the other side's row move too: both halves of the strip say what
  /// their agents are doing, and only one of them is this rail's own.
  const watchAlongsideRow = (entityId) => {
    if (watchedAlongsideId === entityId) return;
    unwatchAlongsideRow?.();
    unwatchAlongsideRow = null;
    watchedAlongsideId = entityId;
    const address = records.rowAddress(entityId);
    if (!address) return;
    unwatchAlongsideRow = subscribeCache(address, () => void refreshAlongside());
  };

  /// The conversation a URL named, when it turns out to be the one across the
  /// line: the project's agent is reachable from every workspace in the
  /// project, so a workspace page may be asked to open a conversation that is
  /// not the workspace's own. Asked once, of the first read of the other side —
  /// after that the rail is wherever the reader has put it.
  const standOnNamedConversation = () => {
    if (!wantedAgentId || onProjectAgentRail || !swap || !projectOwner) return;
    const wanted = wantedAgentId;
    wantedAgentId = null;
    if (agentOf(wanted) || !alongsideEntity.agents.some((agent) => agent.id === wanted)) return;
    swap.toProject(projectOwner, wanted, context.agentView);
  };

  /// The project's own page, on the machine this rail is mounted on.
  const projectPageRoute = () => ({
    name: "project",
    deviceId: context.deviceId ?? null,
    projectId: projectAgent.projectId,
  });

  /// The chip on the panel's head, or null where there is nothing for it to
  /// say: the rail is standing on the project's conversation, and it got here
  /// from a work item whose page is still behind the panel. On the project's
  /// own page the chip would point at the page it is on, which is not a link.
  const projectChip = () =>
    (swap && onProjectAgentRail ? { name: projectName || projectAgent.projectId, route: projectPageRoute() } : null);

  /// The work item under the rule — the workspace or the branch this rail is
  /// the rail of, on whichever side of the swap it sits. It answers for its own
  /// half of the strip: its agents, and whether another can be added to it.
  const belowTheLine = () => (onProjectAgentRail ? alongsideEntity : entity);

  /// The badge the cache gives this rail's project, which its own agent wears.
  const standingProjectBadge = () =>
    projectBadgeAt(feedView, deviceKey(context.deviceId, entity.projectId || context.projectId));

  /// The project's bubble, or null on a rail nobody asked for one on. Its
  /// agents are whichever side of the swap the project is on.
  const projectAgentEntry = () =>
    projectAgent && {
      name: projectName || projectAgent.projectId,
      entityId: projectOwner,
      agents: withRollups(onProjectAgentRail ? stripAgents() : alongsideEntity.agents),
      pinnedAgentId: onProjectAgentRail ? entity.pinnedAgentId : alongsideEntity.pinnedAgentId,
      active: onProjectAgentRail && selectedKind === "agent",
      openAgentId: onProjectAgentRail ? selectedId : null,
    };

  // ---- painting -------------------------------------------------------------

  const releaseFaces = () => {
    faces.forEach((face) => face.renderer.destroy());
    faces.clear();
  };

  const wireBubble = (button, bubble) => {
    // The line is not a control: nothing to press, nothing to drop on.
    if (bubble.type === "separator") return;
    button.onclick = () => pressBubble(button.dataset.bubble, button.dataset.agent);
    if (bubble.type !== "add") bubbleTooltip.wire(button);
    wireBubbleDrop(button);
    const canvas = bubble.pattern ? button.querySelector("canvas.rail-glyph") : null;
    if (!canvas) return;
    faces.set(bubbleKey(bubble), {
      renderer: createPatternRenderer({
        canvas,
        patternIndex: bubble.pattern,
        seed: patternSeed(bubble.id || ""),
      }),
      ink: null,
      dimmed: false,
    });
  };

  /// Whether a file dropped on this bubble has a composer to land in. The `+`
  /// is a chooser, and a bubble standing for a conversation this rail is not on
  /// — the project's, or a workspace agent's from inside the project's — is a
  /// doorway rather than a place to leave a file.
  const bubbleTakesFiles = (type) => type === "ghost" || (type === "agent" && !onProjectAgentRail);

  /// A file dragged onto a bubble is for that agent: the drop opens its
  /// conversation and lands the file in the composer, as if it had been dropped
  /// on the box. Only a bubble that IS the open conversation's takes one — a
  /// file is not an answer to "which harness", nor to "which conversation".
  const wireBubbleDrop = (button) => {
    if (!bubbleTakesFiles(button.dataset.bubble)) return;
    const dragged = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
    const over = (event) => {
      if (!dragged(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      button.classList.add("is-dropping");
    };
    button.addEventListener("dragenter", over);
    button.addEventListener("dragover", over);
    button.addEventListener("dragleave", () => button.classList.remove("is-dropping"));
    button.addEventListener("drop", (event) => {
      button.classList.remove("is-dropping");
      const files = [...(event.dataTransfer?.files || [])];
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      dropFilesOnBubble(button.dataset.bubble, button.dataset.agent, files);
    });
  };

  /// Files waiting for a composer: a drop that switched conversations lands
  /// before the new conversation's box is wired when its history is still
  /// loading, so they are held and handed over when it is.
  let droppedFiles = null;
  const deliverDroppedFiles = () => {
    if (!droppedFiles || !composerControl) return;
    const files = droppedFiles;
    droppedFiles = null;
    composerControl.addFiles(files);
  };
  const dropFilesOnBubble = (type, agentId, files) => {
    droppedFiles = files;
    if (type === "agent" && agentId && (grantsAreShown() || !isSelected({ kind: "agent", agentId }))) {
      openAgent(agentId);
      paint();
      refresh();
    }
    if (!panelOut()) reopenPanel();
    deliverDroppedFiles();
  };

  const releaseFacesLeftBehind = (keysPainted) => {
    for (const [name, face] of [...faces]) {
      if (keysPainted.has(name)) continue;
      face.renderer.destroy();
      faces.delete(name);
    }
  };

  const paintStrip = (strip, bubbles) => {
    const painted = patchList(strip, bubbles, { keyOf: bubbleKey, render: bubbleHtml, wire: wireBubble });
    bubbleTooltip.refresh();
    releaseFacesLeftBehind(new Set(bubbles.map(bubbleKey)));
    syncStripPainters(bubbles, painted, faces);
  };

  /** The pin's state on the standing head. A hosted head has no pin. */
  const syncPanelPin = (panel) => {
    const pin = panel.querySelector(`.${PIN_CLASS}`);
    if (pin) syncPinButton(pin, { subject: PANEL_SUBJECT, pinned });
  };

  /** Whether the work item below the line takes another agent: its own payload
   *  says, or its kind does while the rail is standing on it (null). */
  const anotherAgentOffered = (below) => {
    if (below.kind === "project") return below.canAdd;
    if (!pageTakesNewAgent()) return false;
    return onProjectAgentRail ? below.canAdd : null;
  };

  /** A bubble counts the alerts of the conversation it opens; the project's
   *  bubble, which stands for all of the project's agents, counts each of them. */
  const withAlerts = (bubble) => {
    const agentIds = bubble.type === "project" ? projectAgentEntry().agents.map(({ id }) => id) : [bubble.id];
    const places = bubble.type === "add" ? [] : agentIds.map((id) => ({ deviceId: context.deviceId, kind: "agent", id }));
    return { ...bubble, ...alertsAtPlaces(places) };
  };

  const stripIcon = (bubble, agents, owner) => {
    if (bubble.type !== "agent" && bubble.type !== "project") return null;
    const agent = bubble.type === "project" ? projectPin(owner.agents, owner.pinnedAgentId)
      : agents.find(row => row.id === bubble.id);
    return { deviceId: context.deviceId, projectId: entity.projectId || context.projectId,
      projectBadge: standingProjectBadge(), agentId: agent?.id, provider: agent?.provider,
      isProjectAgent: bubble.type === "project" || isProjectPin(agent) };
  };

  const stripBubbles = () => {
    const below = belowTheLine();
    const agents = withRollups(onProjectAgentRail ? alongsideEntity.agents : stripAgents());
    const owner = projectAgentEntry();
    const bubbles = railBubbles({
      // Below the line are the work item's agents, whichever side of the swap
      // this rail is standing on.
      agents,
      selectedId, selectedKind, kind: below.kind,
      chatCapable: below.chatCapable !== false && pageTakesNewAgent(),
      canAdd: anotherAgentOffered(below),
      pinnedAgentId: below.pinnedAgentId,
      projectAgent: owner,
      projectName,
    });
    const opened = (bubble) => ({ ...bubble, icon: stripIcon(bubble, agents, owner), expanded: panelVisible && Boolean(bubble.active) });
    return bubbles.map(withAlerts).map(opened);
  };

  /** The strip alone, for a change that moves nothing else on the rail. */
  const repaintStrip = () => {
    const strip = standing() && host.querySelector(".rail-strip");
    if (strip) paintStrip(strip, stripBubbles());
  };

  const paint = () => {
    if (!standing()) return;
    if (!host.querySelector(".rail-strip")) {
      releaseFaces();
      host.innerHTML = `<div class="rail-strip"></div>`;
    }
    repaintStrip();
    // The strip is useful immediately; the panel waits for its cached pin
    // choice so a remount never flashes the wrong layout or creates a panel
    // that then has to be discarded.
    if (!pinnedKnown) return;
    let panel = host.querySelector("#rail-panel");
    if (panelOut() && !panel) {
      panel = document.createElement("div");
      panel.className = "rail-panel";
      panel.id = "rail-panel";
      host.insertBefore(panel, host.querySelector(".rail-strip"));
    }
    if (panelOut()) paintPanel();
    else chatSecretGrants.close();
    syncPopover();
  };

  // ---- docked, or a card on the strip ---------------------------------------

  /** Which bubble the popover points at, and where its notch sits along the
   *  panel's edge to point there — down the panel on a desktop, across its foot
   *  on a phone, because that is which way the strip runs. */
  const anchorPopover = (panel, showing) => {
    const bubble = showing ? activeBubble() : null;
    setData(panel, "anchor", bubble ? bubble.dataset.agent || bubble.dataset.bubble : "");
    if (!bubble) return panel.style.removeProperty(ANCHOR_PROPERTY);
    const box = bubble.getBoundingClientRect();
    const frame = panel.getBoundingClientRect();
    const offset = stripRunsAcross()
      ? box.left + box.width / 2 - frame.left
      : box.top + box.height / 2 - frame.top;
    panel.style.setProperty(ANCHOR_PROPERTY, `${Math.round(offset)}px`);
  };

  const activeBubble = () => host.querySelector(`${STRIP_BUTTONS}.active`);

  const grantsRouteIsCurrent = () => supportsChatAgentRoute(placeRoute())
    && placeRoute().deviceId === context.deviceId && placeRoute().projectId === projectOfRail(context, projectId);
  const grantsAreShown = () => selectedKind === "agent" && grantsAgentId === selectedId
    && placeRoute().agentView === "secrets" && placeRoute().agent === grantsAgentId && grantsRouteIsCurrent();

  const syncThreadTimeVisibility = () => {
    threadTimeWatcher?.setVisible(hostShown() && panelVisible && shownPanelMode() === "chat" && !grantsAreShown());
    notifyThreadReaders();
  };

  const syncPopover = () => {
    syncThreadTimeVisibility();
    const card = !pinned;
    host.classList.toggle("rail-unpinned", !pinned);
    host.classList.toggle(COLLAPSED_CLASS, !panelVisible);
    host.classList.toggle(POPOVER_CLASS, card);
    const panel = host.querySelector("#rail-panel");
    if (panel) {
      setAttr(panel, "aria-hidden", !panelVisible);
      panel.toggleAttribute("inert", !panelVisible);
      anchorPopover(panel, card);
    }
    host.querySelectorAll(STRIP_BUTTONS).forEach((bubble) => {
      setAttr(bubble, "aria-expanded", panelVisible && bubble.classList.contains("active"));
      setAttr(bubble, "aria-controls", "rail-panel");
    });
  };

  /** Dock the panel, or let it go. Unpinning leaves the conversation on screen
   *  as the popover it becomes — the same move the inbox's pin makes
   *  (core/inboxShell.js) — unless the press was a way of shutting it. */
  const setPinned = (on) => {
    pinChoicePending = true;
    return pinnedRecord.write({ pinned: on });
  };

  /** A hosted panel is the host's to put away, never its own. */
  const panelCanClose = () => !hosted && panelVisible;

  /** Collapse the live panel without changing its docked/card preference. */
  const closePanel = ({ restoreFocus = false, recordDismissal = false } = {}) => {
    if (!panelCanClose()) return;
    if (recordDismissal && grantsAreShown()) replaceLinkedRailSelection({ agent: selectedId, agentView: "closed" });
    leaveUnreadMarker();
    const trigger = activeBubble();
    closeHeadMenus();
    closeSurfaceOverlay();
    panelMotion.setVisible({
      panel: host.querySelector("#rail-panel"),
      visible: false,
      apply: () => {
        panelVisible = false;
        paint();
      },
    });
    if (restoreFocus) trigger?.focus();
  };

  /** Outside press, Escape and navigation put an unpinned card away without
   * changing the remembered pin preference. */
  const dismissPopover = ({ restoreFocus = false, recordDismissal = false } = {}) => {
    if (pinned || !panelVisible) return;
    closePanel({ restoreFocus, recordDismissal });
  };

  // Native hash navigation reaches this listener before the shell finishes
  // its navigation guards. Keep the exact pin visible during that interval;
  // the shell will retarget it once the destination is accepted.
  const dismissOnNavigation = () => {
    const route = routeFromHash(pageHash());
    const kind = route.name === "trackerTask" ? "project" : route.name;
    if (route.agent && route.agent === selectedId && sameChatHost(App.route, route)) return;
    if (!route.newAgent && canRetarget({ ...route, kind, openAgentId: route.agent, chatRepository })) return;
    dismissPopover();
  };

  const dismissOnEscape = (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    dismissPopover({ restoreFocus: true, recordDismissal: true });
  };

  const dismissOnOutsidePointer = (event) => {
    if (pinned || !panelVisible || host.contains(event.target)) return;
    if (event.target.closest?.(".confirm-popover, #confirm-scrim")) return;
    dismissPopover({ recordDismissal: true });
  };

  // Existing agents keep their carrier. Ignore any remembered terminal view.
  const shownPanelMode = () => "chat";

  const rememberedConversationIsLoading = () =>
    selectedKind === "agent" && !!selectedId && !isProvisionalKey(selectedId) && !agentInFocus();

  const conversationIsUnselected = () =>
    !visibleAgents().length && (!selectedId || isProvisionalKey(selectedId));

  /** Whether the panel is where a new agent would be made, in a workspace that
   *  takes none. The project's own conversation is not the workspace's. */
  const newAgentIsRefused = () => context.kind === "workspace" && !resettingConversation
    && (conversationIsUnselected() || addingAgent()) && !pageTakesNewAgent();

  const offersComposer = () =>
    entity.chatCapable !== false && !newAgentIsRefused();

  const awaitedKey = (agentId) => `${chatRepository.scopeKey}:${agentId}`;

  /** What the composer is wired to: the conversation in the panel, or the agent
   *  it is still waiting to read. */
  const wantedComposer = (shownMode) => {
    if (shownMode !== "chat" || addingAgent()) return "";
    return rememberedConversationIsLoading() ? `awaited:${awaitedKey(selectedId)}` : conversationKey();
  };

  /** Whether this is the project's own agent, on the project's conversation. */
  const isProjectPin = (agent) => entity.kind === "project" && Boolean(agent)
    && agent.id === projectPin(visibleAgents(), entity.pinnedAgentId)?.id;

  /** Whose conversation the panel says it is: "New agent" only where one would
   *  be made, never over an agent the rail has yet to read. */
  const headWho = (agent) => {
    if (agent) return railHeaderName(agent, isProjectPin(agent), projectName);
    if (entity.kind === "task") return "Task agent";
    return rememberedConversationIsLoading() ? "Agent" : "New agent";
  };

  const conversationBodyIdentity = (threadId) => threadId ? `conversation:${threadId}` : "conversation";

  const panelBodyIdentity = () => {
    if (resettingConversation) return "reset";
    if (newAgentIsRefused()) return "refused";
    if (addingAgent()) return "new";
    // Every existing agent uses the same mounted conversation frame. Moving
    // between bubbles changes what the shared thread painter reconciles into
    // that frame; it is not a reason to tear the whole panel down first.
    return conversationBodyIdentity(agentInFocus()?.thread_id);
  };

  const wantedPanelBody = () => `${shownPanelMode()}:${panelBodyIdentity()}`;

  const disposeTitleMotion = () => {
    titleMotion?.dispose();
    titleMotion = null;
  };

  const mountTitleMotion = (panel) => {
    const title = panel.querySelector(".rail-who-work");
    if (title) titleMotion = createChatTitleMotion(title);
  };

  const syncPanelTitle = (panel, fingerprint, title) => {
    if (panel.dataset.title === fingerprint) return;
    const who = panel.querySelector(".rail-who");
    who.querySelector(".rail-who-name").textContent = title.name;
    who.title = title.text || title.name;
    titleMotion?.show({ text: title.text, title: title.text, starting: title.starting });
    panel.dataset.title = fingerprint;
  };

  const syncRemoveWording = (panel, removalWho) => {
    const remove = panel.querySelector(".rail-remove");
    if (!remove) return;
    const wanted = removeButtonTitle(removalWho);
    if (remove.title === wanted) return;
    remove.title = wanted;
    remove.setAttribute("aria-label", wanted);
  };

  const adoptPanelBody = (controller = null) => {
    const panel = host.querySelector("#rail-panel");
    if (!panel) return;
    // The controller already owns the created thread while the optimistic
    // roster is still keyed by the provisional agent. Adopt the chat chrome
    // under that thread's ID before the roster repaint.
    panel.dataset.body = controller
      ? `chat:${conversationBodyIdentity(controller.identity.threadId)}`
      : wantedPanelBody();
    if (controller) panel.dataset.conversation = conversationKey(controller);
  };

  const releaseAwaitedComposer = () => {
    if (!awaitedComposer) return;
    // Only for the agent's own composer taking this one's place. A reader who
    // left keeps the focus they have when they come back.
    const { agentKey } = awaitedComposer;
    const stillHere = selectedKind === "agent" && agentKey === awaitedKey(selectedId);
    awaitedCaret = stillHere ? { agentKey, caret: awaitedComposer.caret() } : null;
    awaitedComposer.dispose();
    awaitedComposer = null;
  };

  /** Give the agent now in the panel what was written while it was awaited,
   *  and the caret if the reader was writing. Any other agent gets neither. */
  const adoptAwaitedWords = (panel, controller) => {
    const agentKey = awaitedKey(controller.identity.agentId);
    const awaited = awaitedCaret?.agentKey === agentKey ? awaitedCaret : null;
    awaitedCaret = null;
    if (!awaited && !hasAwaitedWords(agentKey) && !controller.joiningDraft()) return;
    const input = panel.querySelector(`#${COMPOSER_IDS.input}`);
    handOverAwaitedWords(input, {
      agentKey,
      caret: awaited?.caret,
      controller,
      // The tray reads its files when it is mounted, so it is mounted again.
      onFilesJoined: () => {
        awaitedCaret = { agentKey, caret: caretIn(input) };
        rebindConversationChrome(panel);
      },
    });
  };

  const alertPanel = createAlertPanelSlot({
    visible: hostShown,
    deviceId: context.deviceId, nameOf: (agentId) => conversationAgentLabels()[agentId],
    goTo: (target) => goToAlertMessage(target),
  });
  const syncAlertPanel = (panel) => {
    const awaitedId = rememberedConversationIsLoading() ? selectedId : null;
    const agentId = shownPanelMode() === "chat" ? settledAgentInFocus()?.id || awaitedId : null;
    alertPanel.show(panel.querySelector("[data-alert-panel]"), agentId ? { kind: "agent", agentId } : null);
  };

  const releaseConversationChrome = () => {
    alertPanel.dispose();
    disposeSurfaces();
    disposeComposerClearance?.();
    disposeComposerClearance = null;
    closeHeadMenus();
    composerControl?.dispose?.();
    replyComposer?.dispose();
    replyComposer = null;
    releaseAwaitedComposer();
    composerSecrets?.dispose?.();
    releaseSecretMetadata();
    disposeComposerModelMenu();
    unsubscribeComposerController?.();
    unsubscribeComposerController = null;
    composerController = null;
    composerControl = null;
    composerSecrets = null;
    composerModelMenu = null;
  };

  /** Move the pinned controls to another conversation without touching the
   *  timeline above them. Drafts, uploads and surface state belong to the
   *  controller; the thread frame belongs to the one shared painter. */
  const rebindConversationChrome = (panel) => {
    const standing = panel.querySelector("#rail-footer");
    if (!standing) return;
    releaseConversationChrome();
    standing.outerHTML = composerRowHtml();
    wireComposer(panel);
    syncAlertPanel(panel);
    deliverDroppedFiles();
  };

  // eslint-disable-next-line complexity -- ratchet: this callback is at 16, cap 10 — reduce it, then drop this line
  const paintConversationPanel = () => {
    const panel = host.querySelector("#rail-panel");
    if (!panel) return;
    const agent = agentInFocus();
    // The name remains visible while the topic beneath it changes. Until the
    // agent names its work, the work line says Starting and shimmers.
    const who = headWho(agent);
    const removalWho = agent ? agentRemovalWho(agent) : who;
    const heading = agent ? agentHeading(agent) : null;
    const provider = agent?.provider || "";
    const isProjectAgent = isProjectPin(agent);
    const projectBadge = standingProjectBadge();
    const settled = settledAgentInFocus();
    const removable = canRemoveAgent({
      agents: visibleAgents(),
      agentId: settled ? settled.id : null,
      kind: entity.kind,
      pinnedAgentId: entity.pinnedAgentId,
    });
    const shownMode = shownPanelMode();
    if (shownMode !== "chat" || addingAgent() || rememberedConversationIsLoading()) leaveUnreadMarker();
    // Structural changes replace the controls. Names and topics update inside
    // the kept head; only the work line runs the erase/type animation.
    // The id still distinguishes two unnamed agents on one harness.
    // The place is part of the head: a layout change or a name learned late
    // re-forms it, and nothing else does.
    const layout = chatHeaderLayout(context);
    const place = headPlace(agent);
    // A project agent opened from a workspace already has this link in a hosted bar.
    const chip = place.hosted && place.project ? null : projectChip();
    const headerPlace = { ...place, layout };
    const wantedHead = JSON.stringify([agent ? agent.id : "", provider, isProjectAgent, projectBadge, removable, chipMark(chip), place]);
    const wantedTitle = JSON.stringify([who, heading?.text, heading?.starting]);
    // The body is rebuilt only when what it is showing changed — which face of
    // the agent, and which agent. Same reason as the panel itself.
    const wantedBody = wantedPanelBody();
    const wantedConversation = wantedComposer(shownMode);
    const conversationChanged = panel.dataset.conversation !== wantedConversation;
    if (panel.dataset.body !== wantedBody) {
      disposeTitleMotion();
      disposeTui();
      releaseConversationChrome();
      panel.innerHTML = `${panelHeadHtml(who, shownMode, { agentId: agent?.id, provider, isProjectAgent, projectBadge, removable, menuGroups: surfaceMenuGroupsInFocus(), heading, pinned, removalWho, projectChip: chip, place: headerPlace })}
        <div class="rail-body" id="rail-body"></div>
        ${shownMode === "chat"
          ? `${offersComposer() ? composerRowHtml() : ""}`
          : ""}`;
      panel.dataset.head = wantedHead;
      panel.dataset.title = wantedTitle;
      panel.dataset.body = wantedBody;
      panel.dataset.conversation = wantedConversation;
      mountTitleMotion(panel);
      wireHead(panel);
      if (shownMode === "tui") mountTui();
      else if (offersComposer()) {
        wireComposer(panel);
        deliverDroppedFiles();
        if (autofocusComposerPending) {
          autofocusComposerPending = false;
          panel.querySelector(`#${COMPOSER_IDS.input}`)?.focus();
        }
      }
    } else if (panel.dataset.head !== wantedHead) {
      // The agent's provider arrived after the fact, or the last agent beside
      // this one went away. Rewriting on every poll would eat a press that
      // landed mid-repaint.
      rebuildHead(panel, agent, panelHeadHtml(who, shownMode, {
        agentId: agent?.id, provider,
        isProjectAgent,
        projectBadge,
        removable,
        menuGroups: surfaceMenuGroupsInFocus(),
        heading,
        pinned,
        removalWho,
        projectChip: chip,
        place: headerPlace,
      }));
      panel.dataset.head = wantedHead;
      panel.dataset.title = wantedTitle;
      mountTitleMotion(panel);
      wireHead(panel);
    }
    if (panel.dataset.body === wantedBody
      && conversationChanged
      && panel.dataset.conversation !== wantedConversation
      && wantedConversation) {
      if (panel.querySelector("#rail-footer")) rebindConversationChrome(panel);
      else {
        panel.insertAdjacentHTML("beforeend", composerRowHtml());
        wireComposer(panel);
        deliverDroppedFiles();
      }
      panel.dataset.conversation = wantedConversation;
    }
    const header = panel.querySelector("[data-hosted-chat-head]");
    if (header) setData(header, "chatHeader", chatHeaderForm(layout));
    syncPanelTitle(panel, wantedTitle, { name: who, text: heading?.text, starting: heading?.starting });
    // The remove button names the agent by its topic too, and a topic arriving
    // is not a structural change: it re-reads on the title's beat rather than
    // waiting for a head the rail has no reason to rebuild.
    syncRemoveWording(panel, removalWho);
    syncPanelPin(panel);
    // Written onto the standing button rather than fingerprinted into the head:
    // a press moves this and nothing else, and rebuilding the head for it would
    // take the surface menu and the title's motion with it.
    paintHeadMenus();
    syncSurfaceOverlay();
    syncAlertPanel(panel);
    if (shownMode === "chat") {
      paintChat();
      paintRailStatus();
    }
    usageLimitBanner.sync();
  };

  /** The bell and the … stay put through a rebuild for the same agent: whoever
   *  has one open, or is pressing one of its rows, goes on doing so (#442).
   *  `paintHeadMenus` brings their rows up to date after. Another agent's head
   *  shuts them. */
  const rebuildHead = (panel, agent, markup) => {
    disposeTitleMotion();
    const head = panel.querySelector(".rail-head");
    const [shownAgentId] = JSON.parse(panel.dataset.head);
    if (shownAgentId === (agent?.id || "")) {
      replaceAround(head, markup, HEAD_MENUS_SELECTOR);
      return;
    }
    closeHeadMenus();
    head.outerHTML = markup;
  };

  const syncProjectAgentsUpdateNotice = () => {
    const panel = host.querySelector(".rail-panel");
    if (!panel) return;
    const notice = panel.querySelector(".rail-project-agents-update");
    const outdated = context.kind === "project" && !context.pinnedOnly && entity.projectWorkersSupported === false;
    if (!outdated) { notice?.remove(); return; }
    if (notice) return;
    const message = document.createElement("p");
    message.className = "sub rail-project-agents-update";
    message.textContent = "Update this device to use project workers.";
    panel.querySelector(".rail-head")?.after(message);
  };

  const grantsRecipient = () => {
    if (grantsRosterEmpty) return null;
    return effectiveGrantRecipient(entity.agents.find(agent => agent.id === selectedId), {
      projectId: projectOfRail(context, projectId), ownerId: entity.entityId,
      workspaceId: context.workspaceId,
    });
  };

  const openGrants = () => {
    const recipient = grantsRecipient();
    if (standing() && recipient && grantsRouteIsCurrent()) setPlaceView(recipient.agent_id, "secrets");
  };

  const closeGrants = () => setPlaceView(grantsAgentId);

  const chatSecretGrants = createChatSecretGrants({
    context, active: standing, onClose: closeGrants, onEdit: context.onSecretEdit,
    agentName: id => agentOf(id)?.name || id,
  });

  const grantsChatShown = () => selectedKind === "agent" && shownPanelMode() === "chat";
  const shownGrantsRecipient = () => (grantsChatShown() && !resettingConversation ? grantsRecipient() : null);
  /** Whether the … offers this agent's secrets. */
  function grantsCanOpen() {
    return Boolean(context.secretManagementCache) && Boolean(shownGrantsRecipient()) && grantsRouteIsCurrent();
  }

  const syncChatSecretGrants = () => {
    if (!context.secretManagementCache) return;
    chatSecretGrants.sync(host.querySelector("#rail-panel"), {
      recipient: shownGrantsRecipient() ?? (rosterRead ? null : undefined),
      open: grantsChatShown() && grantsAreShown(),
      current: grantsAreShown,
    });
    paintSurfaceMenu();
  };

  /** The panel, painted for whatever the rail has selected. */
  const paintPanel = () => {
    paintConversationPanel();
    syncProjectAgentsUpdateNotice();
    syncChatSecretGrants();
    syncThreadTimeVisibility();
  };

  /** The head as the host has it, where the rail stands in the host. */
  const syncHostedHead = () => {
    if (hosted) standHostedHead(host.querySelector("#rail-panel .rail-head"));
  };

  const syncDeviceLabel = () => {
    syncDeviceChip(host.querySelector("#rail-panel"), projectDeviceName(context, App.devices));
  };

  const wireHead = (panel) => {
    syncHostedHead();
    syncDeviceLabel();
    const remove = panel.querySelector(".rail-remove");
    if (remove) remove.onclick = () => removeAgent(remove);
    const chip = panel.querySelector(".rail-project-chip");
    if (chip) chip.onclick = (event) => {
      // The anchor's href is the reader's to open elsewhere; a plain press is
      // the app's, and goes there without a page load.
      if (pressIsTheBrowsers(event)) return;
      event.preventDefault();
      go(projectPageRoute());
    };
    const pin = panel.querySelector(`.${PIN_CLASS}`);
    if (pin) pin.onclick = () => panelMotion.run({
      panel,
      direction: pinned ? "popover" : "pinned",
      scroller: panel.querySelector(".rail-body"),
      apply: () => {
        void setPinned(!pinned);
      },
    });
  };

  // ---- chat -----------------------------------------------------------------

  /// The conversation on screen: the window the record holds, opened into the
  /// cache the panel paints from.
  ///
  /// Pressing another bubble switches which conversation that is, and the
  /// switch is what re-points the reader at the other record — and at the
  /// controller that owns it, since every conversation keeps its own window
  /// across a remount (core/chatRepository.js).
  const threadWindow = () => {
    bindConversationCache();
    if (threadAgentId !== selectedId || lazyConversationReadWanted()) {
      threadAgentId = selectedId;
      // Fire and forget: the seed paints when it lands, and until it does the
      // panel shows the conversation it is already holding rather than a gap.
      void watchConversation();
    }
    const held = threadCache.readWindow() || retainedConversationWindow;
    return held ? { items: held.items, activityDigests: held.activityDigests, userMarks: held.userMarks } : null;
  };

  /// Open the record this conversation is held in, and hear it move. Every
  /// write to it — a page the sync layer pulled, a push it applied, a message
  /// this panel just sent — is a repaint from the record and nothing else.
  const effectiveConversationThreadId = (address, threadId) => threadId ||
    (lazyViewReadsEnabled(context.deviceId) && conversationIncarnation?.key === threadAddressKey(address)
      && sameConversationOpening(conversationIncarnation, context.deviceId) ? conversationIncarnation.threadId : "");
  const conversationGenerationKey = (address, threadId = cacheIdentity()?.threadId) =>
    `${threadAddressKey(address)}:${effectiveConversationThreadId(address, threadId) || ""}`;

  const conversationOpeningOwner = (deviceId) => ({
    stamp: conversationOpeningStamp(deviceId), session: contextFor(deviceId)?.session,
  });
  const rememberConversationIncarnation = (record, identity, address) => {
    if (!record?.thread_id || !identity || !address) return;
    conversationIncarnation = { key: threadAddressKey(address), threadId: record.thread_id, ...conversationOpeningOwner(identity.deviceId) };
    // Only actual cached identity normalises a transient reader. A reply to
    // an ID-less legacy cursor cannot prove continuity, so it never promotes
    // that opening's admission; the roster may require its own read.
    conversationCacheKey = `${threadAddressKey(address)}:${record.thread_id}`;
  };

  const observeConversationSeed = (conversation, deviceId, promise) => {
    conversationSeedPromises.set(conversation, {
      stamp: conversationOpeningStamp(deviceId), session: contextFor(deviceId)?.session, promise,
    });
    return promise;
  };

  const seedConversation = (conversation, deviceId) => {
    const held = conversationSeedPromises.get(conversation);
    if (sameConversationOpening(held, deviceId)) return held.promise;
    // Reopens and new sessions re-read cache metadata once. Reader handoff
    // and lazy activation share the actual seed, including a legacy seed that
    // is still in flight. Legacy callers continue receiving its real result.
    const promise = held ? conversation.reread() : conversation.seed();
    return observeConversationSeed(conversation, deviceId, promise);
  };

  const conversationOpeningStamp = (deviceId) => `${conversationOpening}:${deviceContextIdentity(deviceId)}`;
  const sameConversationOpening = (admission, deviceId) => admission?.stamp === conversationOpeningStamp(deviceId)
    && admission.session === contextFor(deviceId)?.session;

  const conversationReadAdmitted = (key, conversation, deviceId) => {
    const admission = conversationReadAdmissions.get(key);
    return sameConversationOpening(admission, deviceId) && (!admission.waitingForGeneration || conversation.generationMismatch());
  };

  const lazyConversationReadWanted = () => {
    const identity = cacheIdentity();
    if (!lazyViewReadsEnabled(identity?.deviceId)) return false;
    const key = conversationGenerationKey(conversationCache.address(), identity?.threadId);
    return !conversationReadAdmitted(key, conversationCache, identity?.deviceId);
  };

  const readConversationWindow = (identity, address, active, call = chatRepository.currentCall()) => {
    const session = contextFor(identity.deviceId)?.session;
    const opening = session?.bridgeEpoch?.current()?.opening;
    return syncThreadWindow({
      ...identity, session, opening, call, address, priority: "foreground",
      active: () => active() && session?.bridgeEpoch?.current()?.opening === opening,
    });
  };

  const rememberConversationRead = (key, owner) => {
    conversationReadAdmissions.delete(key);
    conversationReadAdmissions.set(key, owner);
    if (conversationReadAdmissions.size > 8) conversationReadAdmissions.delete(conversationReadAdmissions.keys().next().value);
  };

  const readAdmittedConversation = async (conversation, identity, address, owner, active) => {
    if (owner.waitingForGeneration) {
      await wakeScopedSync(identity.deviceId, (scope) => scope.kind === "device");
      // A follower only wakes the sync owner. Its own cache subscription
      // admits the waiting read when the repaired window reaches this tab.
      if (conversationReadAdmissions.get(owner.key) !== owner || conversation.generationMismatch()) return;
      owner.waitingForGeneration = false;
    }
    if (active()) await readConversationWindow(identity, address, active);
  };

  const watchLazyConversation = async (conversation, identity, address) => {
    if (!identity || !address) return;
    const stamp = conversationOpeningStamp(identity.deviceId);
    const session = contextFor(identity.deviceId)?.session;
    await seedConversation(conversation, identity.deviceId);
    if (readWaitsForRoster()) return;
    // Admission belongs to the logical opening, not a reader object. A
    // replaced reader can share it only if the address, incarnation, opening
    // and session still pass active() below.
    const threadId = effectiveConversationThreadId(address, identity.threadId);
    identity = threadId ? { ...identity, threadId } : identity;
    const key = conversationGenerationKey(address, identity.threadId);
    const owner = { stamp, session, key, waitingForGeneration: conversation.generationMismatch() };
    const active = () => standing() && stamp === conversationOpeningStamp(identity.deviceId)
      && session === contextFor(identity.deviceId)?.session && owner.key === conversationGenerationKey(conversation.address());
    if (!active() || conversationReadAdmitted(key, conversation, identity.deviceId)) return;
    rememberConversationRead(key, owner);
    await readAdmittedConversation(conversation, identity, address, owner, active);
  };

  /// Follow the cache record of the conversation the rail now stands on,
  /// letting go of the one it stood on before.
  const followConversationRecord = (conversation, address) => {
    const generationKey = conversationGenerationKey(address);
    if (watchedThreadKey === generationKey) return;
    unwatchThread?.();
    unwatchThread = null;
    watchedThreadKey = generationKey;
    if (address) unwatchThread = subscribeCache(address, () => void conversation.reread());
  };

  const watchConversation = async () => {
    const conversation = bindConversationCache();
    const address = conversation.address();
    followConversationRecord(conversation, address);
    if (lazyViewReadsEnabled(cacheIdentity()?.deviceId)) return watchLazyConversation(conversation, cacheIdentity(), address);
    const seeded = observeConversationSeed(conversation, context.deviceId, conversation.seed());
    if (await seeded || readWaitsForRoster()) return;
    const identity = cacheIdentity();
    const askedKey = conversationGenerationKey(address);
    if (!identity || !address || !askedKey) return;
    await readConversationWindow(identity, address,
      () => standing() && askedKey === conversationGenerationKey(conversation.address()));
  };

  const threadFor = () => {
    const scope = pendingThreadScope(selectedId);
    const thread = threadWindow();
    const held = (thread && thread.items) || [];
    // The agent this conversation belongs to may not exist yet — the first
    // message on a work item creates it — and until it does there is no record
    // to write to. That one message is projected over the window instead.
    reconcileOptimistic(scope, held, { keyOf: threadItemKey });
    const items = projectOptimistic(scope, held, { keyOf: threadItemKey });
    if (thread) return { ...thread, items };
    return items.length ? { items } : null;
  };

  /// Ask for the conversation above the window the reader is standing at the
  /// top of.
  ///
  /// A long conversation is held as a window over its newest items, so the top
  /// of the scroller is a floor rather than the start, and this is what lifts
  /// it. The page is written into the record (core/agentRailContext.js), which
  /// is what repaints the panel — the one read this rail makes, landing where
  /// every other write to the conversation lands. One page in flight at a time:
  /// a scroll gesture fires the handler many times over, and each of those
  /// would otherwise be a round trip for the same history.
  const olderReadRequest = (checking = false) => {
    if (!panelVisible) return null;
    const seek = threadCache.olderPageParam();
    if (!seek || !(threadCache.hasOlderItems() || checking) || !entity.entityId) return null;
    const call = chatRepository.currentCall();
    const addressed = controllerForAgent(agentOf(selectedId));
    return { seek, call, addressed, asked: selectedId, address: bindConversationCache().address() };
  };

  const fetchOlderPage = async ({ call, addressed, seek, asked, address }, { quiet, stretch }) => {
    try {
      return await railContext.olderPage(call, {
        entityId: addressed?.identity.entityId || entity.entityId,
        agentId: addressed?.identity.agentId || asked,
        threadId: addressed?.identity.threadId,
        beforeSequence: seek.before_sequence,
        address,
        ...stretch,
      });
    } catch (error) {
      if (!quiet) notifyError("Could not load older messages", error.message);
      return null;
    }
  };

  /// Show the reader the conversation above what the timeline draws: the next
  /// entries the cache holds, drawn at once, and once it holds no more, the
  /// page above it from the bridge.
  const showEarlierEntries = () => {
    if (!timelineSlice.hasHiddenEntries()) {
      readToEarlierRow();
      return;
    }
    timelineSlice.showEarlier();
    paintChat({ olderItemsPrepended: true });
  };

  /// Draw the timeline down to `sequence` if it stops short of it, so what is
  /// about to be gone to — a deep link's row, a tick's message — is there.
  ///
  /// Whether it is drawn is whether the entry that owns it is: its own row, or
  /// the run the held items say it is folded into. Never whether some drawn
  /// run's numbers cover it, since a subagent's calls fold under the call that
  /// spawned them wherever they land and one run's span can reach across
  /// another's (#158).
  const drawDownTo = (sequence) => {
    const body = host.querySelector("#rail-body");
    const wanted = Number(sequence);
    if (!body || !Number.isFinite(wanted)) return;
    const key = paintedEntryKeyOf(wanted);
    if (key === null) {
      drawDownToUnheld(body, wanted);
      return;
    }
    if (!body.querySelector(`.thread-items > [data-key="${key}"]`)) reachDownTo(Number(key));
  };

  /// A sequence the window does not hold has no owner in hand to go by. It is a
  /// row an open run fetched, or it sits in the cut half of a run whose digest
  /// reaches back over it, or it is older than anything held and has no row to
  /// draw down to.
  const drawDownToUnheld = (body, wanted) => {
    if (cutRunKeyAt(body, wanted) || body.querySelector(`.thread-items [data-sequence="${wanted}"]`)) return;
    const heldFrom = threadCache.windowFloorSequence() ?? wanted;
    if (wanted < heldFrom && !digestCovering(paintedDigests, wanted)) return;
    reachDownTo(Math.max(wanted, heldFrom));
  };

  const reachDownTo = (sequence) => {
    timelineSlice.reachDown(sequence);
    paintChat({ olderItemsPrepended: true });
  };

  /// One page of older history, read and painted. False when it did not land.
  /// A `quiet` page goes into the record and is not shown yet: it is on the way
  /// to one the reader asked for (core/userMarkJump.js).
  const readOlderPage = async (asked, options) => {
    const request = asked === selectedId ? olderReadRequest(options.checking) : null;
    const page = request && await fetchOlderPage(request, options);
    if (!page || !standing() || asked !== selectedId) return false;
    await rereadOlderItems();
    // Another conversation's rows are not history arriving above this one's.
    if (!standing() || asked !== selectedId) return false;
    if (!options.quiet) showOlderPage();
    return true;
  };

  /// The record is what the page went into; this is the paint that keeps the
  /// reader's place as the history arrives above them.
  const rereadOlderItems = () => {
    if (chatLanding.active()) unreadMarker?.leave();
    olderItemsAwaitingPaint = true;
    return bindConversationCache().reread();
  };

  const showOlderPage = () => {
    // The page is above the floor of what is drawn, so it is shown as the next
    // entries would have been from the cache. Asked for only once the page is
    // in hand: any paint before that, such as one for a retained floor the page
    // brought, would spend the ask on the old window (#368).
    timelineSlice.showEarlier();
    paintChat({ olderItemsPrepended: true });
  };

  const olderPageFloor = () => threadCache.olderPageParam()?.before_sequence ?? null;

  const canReadOlder = (checking) => !loadingOlderItems && !!olderReadRequest(checking);

  /// Read older pages until `reached`, one walk at a time (core/olderPageWalk.js).
  let olderWalk = null;
  const readOlderItems = (reached, options = {}) => {
    if (!canReadOlder(options.checking)) return Promise.resolve(WALK.stopped);
    olderWalk = walkOlderItems(reached, options);
    return olderWalk;
  };

  const walkOlderItems = async (reached, { limit, ...options }) => {
    const asked = selectedId;
    const visit = openingVisit;
    loadingOlderItems = true;
    const ended = await walkOlderPages({
      readPage: () => readOlderPage(asked, options),
      reached,
      floor: olderPageFloor,
      hasOlder: () => threadCache.hasOlderItems(),
      limit,
    });
    loadingOlderItems = false;
    if (!standing()) return ended;
    // The conversation gone to meanwhile may owe a read this one held back.
    if (asked !== selectedId || visit !== openingVisit) paintChat();
    else if (ended === WALK.reached) loadOpeningHistory();
    // A capped or failed walk is the reader's to carry on, not the next paint's.
    else if (limit !== Infinity) visit.fillAsked = true;
    return ended;
  };

  /// Read history until it reaches down to one of the reader's own messages,
  /// a full page at a time and drawing none of it on the way.
  const loadHistoryUntil = async (reached) => {
    const asked = selectedId;
    const there = () => asked !== selectedId || reached(olderPageFloor());
    await olderWalk;
    if (there() || !threadCache.hasOlderItems()) return asked === selectedId ? "loaded" : "left";
    const enough = (floor) => !standing() || asked !== selectedId || reached(floor);
    const ended = await readOlderItems(there, { limit: Infinity, quiet: true, stretch: { ...JUMP_STRETCH, enough } });
    if (!standing() || asked !== selectedId || (ended === WALK.stopped && !olderReadRequest())) return "left";
    return ended === WALK.reached || ended === WALK.exhausted ? "loaded" : "failed";
  };

  const userMarkJump = createUserMarkJump({
    load: loadHistoryUntil,
    land: (sequence) => goToUserMessage(host.querySelector("#rail-body"), String(sequence), { reveal: drawDownTo, behavior: "auto" }),
    showLoading: (sequence) => showUserTickLoading(host.querySelector("#rail-body"), sequence),
    notify: notifyError,
  });

  // A reply or deep link may point into a past activity group. Its message
  // is already cached, so draw that group synchronously for goToMessage.
  const revealMessage = (sequence) => {
    drawDownTo(sequence);
    const item = paintedThreadItems.find((held) => held.data?.sequence === Number(sequence));
    if (!compactAgentMessage(item, conversationDetail())) return;
    const body = host.querySelector("#rail-body");
    const key = runKeyHolding(body, sequence);
    if (!key || activityRunOpenKeysAt(body, key).length) return;
    conversationRuns().toggle(key);
    paintChat();
  };

  /// To the message an alert was raised with (#538), whoever sent it.
  const messageArrival = createArrivalMark("thread-message-target");
  const goToAlertMessage = createMessageJump({
    jump: userMarkJump,
    load: loadHistoryUntil,
    land(sequence) {
      const row = goToMessage(host.querySelector("#rail-body"), sequence, { reveal: revealMessage });
      if (row) messageArrival.show(row);
      return Boolean(row);
    },
    holds: (sequence) => deliveredSequenceOf() >= sequence && Boolean(host.querySelector("#rail-body .thread-items > [data-key]")),
    visit() {
      const asked = selectedId;
      return () => standing() && asked === selectedId;
    },
  });

  const stopAnswerJumps = wireAnswerJumps(host, goToAlertMessage, "agent");

  /// Learn where the reader's messages above the window are, where the record
  /// does not say yet. The list lands in the record, which repaints the panel.
  const readOwedMarks = createUserMarksReader();
  const loadUserMarks = () => {
    const identity = cacheIdentity();
    if (!identity || bridgeCapabilities(identity.deviceId)?.threads?.userMessages !== true) return;
    const conversation = bindConversationCache();
    const generation = conversationGenerationKey(conversation.address());
    void readOwedMarks({
      window: threadCache.readWindow(), address: conversation.address(), call: chatRepository.currentCall(),
      entityId: identity.entityId, agentId: identity.agentId, threadId: identity.threadId,
      active: () => standing() && generation === conversationGenerationKey(conversation.address()),
    });
  };

  /// An ask for earlier messages is answered by a row the reader did not have.
  /// A page that only raised a folded run's count is read past (#327).
  const readToEarlierRow = (options) => {
    const floor = olderPageFloor();
    void readOlderItems(() => timelineSlice.drawsRowAbove(floor), options);
  };

  /// The reader asking whether the record is wrong that nothing is above it
  /// (core/historyStart.js). The same bounded walk, and only ever on a press:
  /// scrolling and opening go by what the record says.
  const historyStart = () => historyStartOf(threadCache.readWindow());
  const checkForEarlierMessages = () => {
    if (historyStart().offersCheck) readToEarlierRow({ checking: true });
  };

  /// The chat tab of a work item with no agent: which harness to make one on,
  /// where the conversation would be. The composer below it is the live one —
  /// sending is what creates the highlighted agent and speaks to it.
  ///
  /// Rewritten when the highlight or available harnesses move, for the same reason the strip is:
  /// a poll that replaced these buttons would swallow the press landing on one.
  const paintNewAgent = (body) => {
    const chosen = newAgentChoice().provider;
    const providers = pickerProviders(chosen);
    const notice = workerCreationNotice();
    // The notice is part of what was offered: a form opened by its link paints
    // before the roster says the project already has its coordinator.
    const offered = JSON.stringify([harnessPickerKey(providers), Boolean(notice), newAgentWork().role]);
    if (body.dataset.newAgent === chosen && body.dataset.newAgentProviders === offered) return;
    body.innerHTML = `<div class="rail-newagent">
      <p>Start a new conversation</p>
      ${notice}
      ${harnessPickerHtml(providers, chosen)}
      <div class="rail-newagent-name">
        <label for="${NEW_AGENT_NAME_ID}">Agent name <em>optional</em></label>
        <input type="text" data-new-agent-name ${fieldTraits("line")}
          placeholder="Rail scroll" ${agentNameInputAttributes(NEW_AGENT_NAME_ID, pendingAgentName)}>
        ${agentNameNoteHtml(NEW_AGENT_NAME_ID, pendingAgentName)}
      </div>
      <div class="rail-newagent-work">
        <label><span>Role <em>optional</em></span>
          <select data-new-agent-role aria-label="What this agent is to be">
            <option value="">No particular role</option>
            ${AGENT_ROLES.map((role) => `<option value="${esc(role.id)}"${role.id === newAgentWork().role ? " selected" : ""}>${esc(role.label)}</option>`).join("")}
          </select></label>
        ${levelFieldHtml(context.deviceId, newAgentWork().level)}
      </div>
      <p class="dim rail-newagent-resolved" data-new-agent-resolved></p>
    </div>`;
    body.dataset.newAgent = chosen;
    body.dataset.newAgentProviders = offered;
    // Held outside the repaint: the picker rewrites itself when the harness
    // highlight moves, and a name half-typed must not go with it.
    const nameInput = body.querySelector("[data-new-agent-name]");
    wireAgentNameField(nameInput);
    nameInput.oninput = () => { pendingAgentName = nameInput.value; };
    // The reader is told what "coding / deep" will actually start, before they
    // press: the device's grid answers it, and the answer is not guessable
    // from two words in a select.
    // What the chosen role will actually start, and how much direction it
    // will want — neither is guessable from a word in a select.
    const previewHost = body.querySelector("[data-new-agent-resolved]");
    const preview = () => {
      const role = newAgentWork().role;
      const chosen = role ? modelForRole(roleModelsOf(catalog), role) : null;
      if (!role) {
        previewHost.textContent = "";
        return;
      }
      if (!chosen) {
        previewHost.textContent = "No model is set for that role; the device default starts.";
        return;
      }
      const direction = AGENT_CAPABILITIES.find((entry) => entry.id === chosen.capability);
      previewHost.textContent = `Starts ${chosen.model} — ${direction?.direction || chosen.capability}`;
    };
    body.querySelector("[data-new-agent-role]").onchange = (event) => selectAgentRole(event.target.value);
    mountLevelField(body, (level) => writeNewAgentWork("level", level));
    preview();
    wireHarnessChooser(body);
  };

  const wireHarnessChooser = (body) => {
    body.querySelector(".rail-harness-picker").onclick = (event) => {
      const card = event.target.closest(".rail-harness-choice");
      if (!card || card.disabled) return;
      if (card.dataset.provider === newAgentChoice().provider) {
        card.focus();
        return;
      }
      // A model belongs to its harness, so moving the highlight drops one
      // chosen under the harness beside it and brings the pressed harness's
      // own saved model and effort instead.
      if (!resettingConversation) writeNewAgentWork("role", "");
      writeNewAgentChoice(clampStoredAgentChoice(catalog, newAgentDefaultsFor(card.dataset.provider)));
      paintChat();
      body.querySelector(".rail-harness-choice.chosen")?.focus();
    };
  };

  /// The open runs of the conversation the panel is showing.
  ///
  /// One handle per conversation: switching bubbles is a different thread, with
  /// its own sequences and its own folds, so the runs the reader had open in
  /// the one they left do not follow them into the next.
  const conversationRuns = () => {
    const identity = controllerInFocus().identity;
    const runsFor = `${identity.entityId || ""}:${identity.agentId || ""}:${identity.conversationId || ""}:${identity.threadId || ""}`;
    if (!activityRuns || activityRunsFor !== runsFor) {
      activityRuns?.dispose();
      activityRunsFor = runsFor;
      activityRuns = createActivityRuns({
        deviceId: cacheScope?.deviceId,
        entityId: identity.entityId,
        agentId: identity.agentId,
        conversationId: identity.conversationId,
        threadId: identity.threadId,
        call: (method, params) => chatRepository.currentCall()(method, params),
        onChange: () => {
          if (!standing() || activityRunsFor !== runsFor) return;
          // Presence alone is in the ordinary paint fingerprint; a later
          // announcement can replace the rows under the same run key, so the
          // record moving explicitly invalidates that fingerprint.
          paintedChat = null;
          paintChat();
        },
      });
      // Everything else the panel remembers about the conversation goes with
      // it: a line ruled in one thread marks nothing in the next, and how far
      // this panel read one says nothing about the other.
      leaveUnreadMarker();
      if (!unreadMarkers.has(runsFor)) unreadMarkers.set(runsFor, createUnreadMarker(() => {
        unreadFrom = null;
        if (standing()) paintChat();
      }));
      unreadMarker = unreadMarkers.get(runsFor);
      readReporter = createChatReadReporter();
      timelineSlice.reset();
      openingVisit = { fillAsked: false };
    }
    return activityRuns;
  };

  // The marker's clock starts when the newest agent message has been read;
  // trailing user messages and activity do not delay it until scroll bottom.
  // A window that does not reach the read cursor cannot rule New: its oldest
  // unread row is not the first unread message (#1211). No line until a page
  // covers the cursor, whether the opening still holds or the reader took over.
  const unreadLineFor = (thread, readThrough = 0) => {
    if (openingNeedsHistory(thread)) return null;
    const items = threadItems(thread);
    return unreadMarker?.update({ ...replyBoundary(agentInFocus(), items), items, readThrough },
      { restartAfterRead: !chatLanding.holding() }) ?? null;
  };

  // Push bodies can precede the roster count. Only rows added since
  // this visit's first paint are evidence of a new reply in that case.
  function replyBoundary(agent, items) {
    if (liveCursor === null) liveCursor = items.findLast(isWireItem)?.data.sequence ?? null;
    const read = agentUnreadCursor(agent);
    if (agent?.unread_count) return { cursor: read, unreadCount: agent.unread_count };
    if (read === null && !agent?.watched) return { cursor: null, unreadCount: 0 };
    const cursor = Math.max(read ?? 0, liveCursor);
    const arrived = items.some(item => isAgentMessage(item) && item.data.sequence > cursor);
    return { cursor, unreadCount: Number(arrived) };
  }

  function syncUnreadPill(body) {
    if (unreadPill?.scroller !== body) {
      unreadPill?.dispose();
      unreadPill = mountChatUnreadPill(body, {
        content: () => body.querySelector(".review-thread"),
        count: () => agentInFocus()?.unread_count || pendingReplyCount(),
        jump: line => chatLanding.jumpToUnread(line),
      });
    }
    unreadPill.sync();
  }

  function pendingReplyCount() {
    if (unreadFrom === null) return 0;
    const cursor = agentUnreadCursor(agentInFocus()) ?? 0;
    return paintedThreadItems.filter(item => isAgentMessage(item)
      && item.data.sequence >= unreadFrom && item.data.sequence > cursor).length;
  }

  /// What the daemon last said each run over this window totals: the digests
  /// the timeline on screen was drawn with.
  ///
  /// The paint is what holds them rather than the cache, because the two part
  /// company — a tick that lets a broken window go still paints the rows and
  /// digests it was drawn from — and a run is pressed on the timeline the
  /// reader is looking at, not on the window behind it.
  const digestsInHand = () => paintedDigests;

  /// The items fetched for a run, by the key the fold names it with — the runs
  /// hold the span each fetch covered, so there is nothing to translate here.
  const fetchedRunItems = (runKey, digestStarts) => conversationRuns().itemsOf(runKey, digestStarts);

  /// How far the window has taken delivery of the conversation. The one number
  /// that moves for an item mutated in place — a call answered, a message
  /// marked seen — which changes what a row says without changing how many
  /// rows there are.
  const deliveredSequenceOf = () => threadCache.readWindow()?.deliveredSequence || 0;

  const threadItems = (thread) => (thread && thread.items) || [];

  const drawnChatContent = () => {
    const floor = timelineSlice.drawnFloor();
    const drawn = loadedConversationItems().filter((item) => {
      const sequence = Number(item.data?.sequence ?? NaN);
      return floor === null || !isWireItem(item) || !Number.isFinite(sequence) || sequence >= floor;
    });
    return JSON.stringify(drawn);
  };

  /** Where this rail is standing, for the links a message from another agent
   *  carries: the machine the conversation is held on, and the project whose
   *  page it is on — a workspace route is written from both, and the sender
   *  names only the workspace. */
  const conversationPlace = () => ({
    deviceId: context.deviceId ?? null,
    projectId: entity.projectId || context.projectId,
    // What this project is called, for the one row that names Build's own
    // agent for it: "Build Builder" rather than four characters of an id (#40).
    projectName: projectName || knownProjectName(context),
    projectBadge: standingProjectBadge(),
  });

  /** What this project's agents are called, for the one row that names an
   *  agent it is not standing on: a tracking notice's "X did Y". The maintainer
   *  asked for a name they recognise, and "Agent 01M2" is not one. */
  const conversationAgentLabels = () => {
    const place = conversationPlace();
    if (!place.projectId || !place.deviceId) return {};
    return agentLabelsOf(assignableAgents(feedView, deviceKey(place.deviceId, place.projectId)));
  };

  /** Current cached names and models for message attribution. */
  const conversationAgentModels = () => {
    const place = conversationPlace();
    return agentModelsFromFeed(feedView, deviceKey(place.deviceId, place.projectId));
  };

  const speakerName = (agent) => agent?.name || isProjectPin(agent) ? headWho(agent) : providerShortName(agent?.provider);

  const agentLabelsSignature = () =>
    Object.entries(conversationAgentLabels())
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([id, label]) => `${id}:${label}`)
      .join(",");

  let alertPaints = 0; // moves with the device's alerts
  const chatFingerprintOf = (thread, agentLabel) => {
    const openRuns = conversationRuns().openKeys();
    const controller = controllerInFocus();
    return chatPaintFingerprint({
      deliveredSequence: deliveredSequenceOf(),
      itemCount: threadItems(thread).length,
      digests: digestsOf(thread),
      openRunKeys: openRuns,
      fetchedRunKeys: conversationRuns().readyStarts(),
      selectedAgentId: selectedId,
      agentLabel: JSON.stringify([agentLabel, speakerName(agentOf(selectedId))]),
      unreadFrom,
      detail: conversationDetail(),
      agentLabels: `${agentLabelsSignature()}:${agentModelsSignature(conversationAgentModels())}:${isProjectPin(agentOf(selectedId))}:${projectBadgeSignature(standingProjectBadge())}`,
      secretMetadata: secretMetadataSignature(),
      slice: `${timelineSlice.signature()}:${threadCache.hasOlderItems()}:${historyStart().key}:${userMarksSignature(thread)}`,
      ...threadOfferState(controller.threadState),
    }) + `|${controller.canDismissFailed()}|${controller.canReply()}|${alertPaints}`;
  };

  /// The conversation, unless nothing it is drawn from has moved.
  ///
  /// Everything else the panel shows — the composer, the pills, the read report
  /// — is about the agent rather than about what it said, so a skipped timeline
  /// never skips those.
  const prepareChatLanding = (body, thread) => {
    // A previously saved tail may predate forward paging. Until history
    // reaches the real boundary, keep its first cached row in view.
    if (chatLanding.active()) unreadMarker?.leave();
    unreadFrom = unreadLineFor(thread);
    const missing = chatLanding.active() && !!agentInFocus()?.unread_count && unreadFrom === null;
    const waitingForHistory = openingNeedsHistory(thread) || missing;
    const landing = chatLanding.prepare(body, {
      hasItems: threadItems(thread).length > 0,
      target: unreadFrom,
      waitingForHistory,
      followUnread: true,
    });
    return { ...landing, fallbackToStart: waitingForHistory };
  };

  const newestRowSequence = (items) => items.at(-1)?.data?.sequence;
  // What the drawn timeline previews. Asked for once per newest row and visit
  // (core/activityRuns.js): a timeline that comes back into view unchanged is
  // not drawn again, and a preview that failed in the last visit is still owed.
  let paintedPreview = null;
  const loadPaintedPreview = (runs) => {
    if (paintedPreview) void runs.loadPreview(paintedPreview.digests, `${previewVisit}:${paintedPreview.newest}`);
  };
  // A staged send can move its conversation to a new thread before its row is
  // painted, and the new thread has another controller.
  const outgoingSends = createOutgoingSends((sender, shown) => sender === shown
    || Boolean(sender.identity.conversationId) && sender.identity.conversationId === shown.identity.conversationId);
  const paintTimeline = (body, thread, olderItemsPrepended) => {
    const provider = (agentOf(selectedId) || {}).provider;
    const agentLabel = providerLabel(provider);
    // Whose conversation this is, settled first: a switch drops everything the
    // panel remembers about the last one, including the line about to be ruled.
    const runs = conversationRuns();
    if (!body.querySelector(".thread-items")) timelineSlice.reset();
    const landing = prepareChatLanding(body, thread);
    const opening = landing.opening;
    const fingerprint = chatFingerprintOf(thread, agentLabel);
    if (fingerprint === paintedChat && !opening) {
      loadPaintedPreview(runs);
      return;
    }
    const detail = conversationDetail();
    const digests = digestsAtDetailLevel(digestsOf(thread), detail);
    // The conversation an option reply is keyed under: the controller's, since
    // the record holds the window and not the name of the thread it is over.
    const controller = controllerInFocus();
    const conversationId = controller.identity.conversationId;
    const held = threadItems(thread);
    for (const edit of displacedPostEdits(body, held)) controller.preserveLostPostEdit(edit.operationId, edit.body);
    const newest = newestRowSequence(held);
    const activityChanged = newest !== newestRowSequence(paintedThreadItems);
    const shown = itemsAtDetailLevel(held, detail);
    const built = timelineEntries(shown, agentLabel, conversationId, digests, {
      detail,
      openRuns: runs.openKeys(),
      runItemsOf: fetchedRunItems,
      runStateOf: (key, digestStarts) => runs.stateOf(key, digestStarts),
      previewItemsOf: (digests) => runs.previewItems(digests),
      threadState: controller.threadState,
      canDismissFailed: controller.canDismissFailed(),
      canReply: controller.canReply(),
      unreadFrom,
      speakers: { agent: { agentId: selectedId, name: speakerName(agentOf(selectedId)), provider, isProjectAgent: isProjectPin(agentOf(selectedId)) } },
      place: { ...conversationPlace(), agentId: selectedId, entityId: controller.identity.entityId },
      workspaces: (feedView?.workspaces || []).filter((workspace) =>
        workspace.projectKey === deviceKey(conversationPlace().deviceId, conversationPlace().projectId)),
      agentLabels: conversationAgentLabels(),
      agentModels: conversationAgentModels(),
      secretMetadata,
      // So a filtered timeline says so, rather than claiming the
      // conversation has nothing on the record.
      hiddenByLevel: held.length - shown.length,
      slice: timelineSlice.request(),
      olderOnBridge: threadCache.hasOlderItems(),
      historyStartEntry: historyStart().entry,
      userMarksAbove: userMarksAbove(thread),
    });
    if (opening && runs.preparePreview(built.previewDigests)) {
      chatLanding.reset();
      return;
    }
    paintedDigests = digests;
    paintedThreadItems = held;
    timelineSlice.settle(built.sliced);
    paintedEntryKeyOf = built.entryKeyOf;
    // Taken after the slice settles, so the floor it settled on is not news to
    // the next tick.
    paintedChat = chatFingerprintOf(thread, agentLabel);
    paintedChatItemCount = held.length;
    paintedChatContent = drawnChatContent();
    // No composer in here: the box is pinned below this scroller, so what the
    // poll repaints is the timeline and only the timeline.
    timedPaint("chat", () => {
      paintThreadKeepingPlace(body, (activityMotion) => {
        paintThreadEntries(body, built, { activityMotion });
        wireTimeline(body);
      }, { olderItemsPrepended, activityChanged, ...landing });
      chatLanding.painted(body.querySelector(".review-thread"));
      syncUserMessageTicks(body);
      messageArrival.keep(body);
      outgoingSends.land(controller, (operationId) => {
        const row = operationRowElement(body, built, operationId);
        if (row) chatLanding.toEnd();
        return row;
      });
    });
    paintedPreview = { digests: built.previewDigests, newest };
    loadPaintedPreview(runs);
  };

  const chatIsVisible = () => standing() && hostShown() && panelVisible && !document.hidden && shownPanelMode() === "chat";
  const unregisterSyncThread = registerSyncThread(
    () => ({ ...controllerInFocus().identity, deviceId: context.deviceId, unreadAfter: unreadPageCursor(agentInFocus()) }),
    () => selectedKind === "agent" && !resettingConversation && !conversationIsUnselected()
      && !grantsAreShown() && chatIsVisible() && syncPaneShown(host),
    () => conversationOpening,
  );

  /// What stands where there is neither a conversation nor a way to start one.
  const chatNoticeHtml = () => {
    if (entity.chatCapable === false) return '<div class="rail-chat-loading">This workspace does not have an agent conversation yet.</div>';
    return newAgentIsRefused() ? `<div class="rail-chat-loading rail-no-new-agent">${esc(workspaceTakesNoAgentText)}</div>` : "";
  };

  const paintChat = ({ olderItemsPrepended = false } = {}) => {
    if (!chatIsVisible()) return;
    const body = host.querySelector("#rail-body");
    if (!body) return;
    const notice = chatNoticeHtml();
    if (notice) {
      body.innerHTML = notice;
      return;
    }
    if (resettingConversation) {
      paintResetChooser(body);
      syncComposer();
      return;
    }
    if (conversationIsUnselected() || addingAgent()) {
      paintNewAgent(body);
      syncComposer();
      syncSurfaces();
      return;
    }
    paintConversation(body, olderItemsPrepended || olderItemsAwaitingPaint);
  };

  /// The open conversation: its timeline, and everything around it that is
  /// about the agent rather than about what it said.
  const paintConversation = (body, prepended) => {
    // Asked for either way: this is what starts the watch on the record.
    const thread = threadFor();
    if (readerPlaceUnknown()) return;
    if (!thread && rememberedConversationIsLoading()) {
      body.innerHTML = '<div class="rail-chat-loading">Loading conversation…</div>';
      paintedChat = null;
      return;
    }
    paintTimeline(body, thread, prepended);
    olderItemsAwaitingPaint = false;
    // Assignment rather than a listener: the scroller outlives every repaint,
    // and adding one per paint would ask for the same page once per tick.
    wireReaderMotion(body);
    body.onscroll = () => {
      if (!panelVisible) return;
      cancelHistory?.();
      if (body.scrollTop <= OLDER_ITEMS_TRIGGER_PX && !(chatLanding.active() && agentInFocus()?.unread_count)) {
        cancelHistory = whenReaderSettles(body, showEarlierEntries);
      }
      scheduleUserMessageTickSync(body);
      reportAfterLanding(body);
    };
    syncComposer();
    openEnvironmentSecretIntent();
    syncSurfaces();
    syncUserMessageTicks(body);
    syncUnreadPill(body);
    reportAfterLanding(body);
    loadOpeningHistory();
    loadUserMarks();
  };

  /// Where the reader left off is the row's to say. A timeline drawn before
  /// the row is read lands at the end, and has settled there by the time the
  /// row rules the New line. So nothing is drawn for a conversation whose agent
  /// the rail has not read yet: its first frame is the one that lands (#1667, a
  /// hosted panel is there from the frame it is mounted in).
  const readerPlaceUnknown = () => !rosterRead && !agentInFocus();

  const reportAfterLanding = (body) => {
    if (!chatLanding.waiting()) reportRead(body);
  };

  /// What the opening still lacks. A walk under way holds this back, and its
  /// end asks again, so only a fill that starts spends the visit's one.
  const loadOpeningHistory = () => {
    if (!canReadOlder()) return;
    if (chatLanding.active() && openingNeedsOlderPage()) {
      // As many pages as it takes: the read cursor is a place, and near.
      void readOlderItems(() => !openingNeedsOlderPage(), { limit: Infinity });
      return;
    }
    // Finish the forward read before deciding how much earlier context
    // fits. A page made entirely of notices can precede a full page of replies.
    if (!openingVisit.fillAsked && !threadCache.readWindow()?.catchingUpThrough && timelineStopsShort()) {
      openingVisit.fillAsked = true;
      void readOlderItems(() => !timelineStopsShort());
    }
  };

  /// Whether the timeline leaves the panel unfilled with more to read. Nothing
  /// scrolls there, so scrolling cannot ask for the page above (#327).
  const timelineStopsShort = () => {
    const body = host.querySelector("#rail-body");
    return !!body?.querySelector(".thread-items") && chatStopsShort(body)
      && threadCache.hasOlderItems() && !timelineSlice.hasHiddenEntries();
  };

  // These questions use the held record, never transport/connection state.
  const openingNeedsOlderPage = () => {
    const agent = agentInFocus();
    const cursor = agentUnreadCursor(agent);
    const covered = threadCache.readWindow()?.forwardFrom;
    if (Number.isFinite(covered) && cursor >= covered) return false;
    return !!agent?.unread_count && Number.isFinite(cursor) && threadCache.hasOlderItems()
      && threadCache.windowFloorSequence() > cursor + 1;
  };
  const openingNeedsHistory = (thread) => {
    const agent = agentInFocus();
    return !thread || (!!agent?.unread_count && agentReadCursor(agent) === null) || openingNeedsOlderPage();
  };

  /// The reader pressing a folded run, settled: the fold has flipped, and
  /// whatever the new side needed fetching has landed.
  ///
  /// The repaint draws the box open or shut, and updates the same button.
  /// A run the window holds whole is drawn from the window, and one the page cut
  /// is asked for; the daemon holds the half that never travelled.
  ///
  /// The pressed box says how far the run reaches on this side, which is what
  /// keeps the live tail out of the cache: its digest stops where the last page
  /// cut it, and every delta since has landed on the run without moving it.
  const pressActivityRun = async (runKey) => {
    const runs = conversationRuns();
    const body = host.querySelector("#rail-body");
    // Read the live span and all its bridge runs before toggling repaints it.
    const runThrough = activityRunThroughAt(body, runKey);
    const boundary = lastRunBoundary(paintedThreadItems);
    const digests = activityRunDigestsAt(body, runKey).map((start) =>
      runDigestToFetch(digestsInHand(), start, paintedThreadItems, boundary > start ? 0 : runThrough));
    const opened = runs.toggle(runKey, activityRunOpenKeysAt(body, runKey));
    const loading = opened ? digests.filter(Boolean).map((digest) => loadActivityRun(runs, digest)) : [];
    await Promise.all([runs.whenFoldPainted(), ...loading]);
  };

  const loadActivityRun = (runs, digest) => runs.open(digest).catch((error) => {
    notifyError("Could not load this activity", error.message);
  });

  const retryActivityRun = (runKey) => {
    const runs = conversationRuns();
    const starts = activityRunDigestsAt(host.querySelector("#rail-body"), runKey);
    for (const start of starts) {
      if (!runs.stateOf(runKey, [start])?.error) continue;
      const digest = digestCovering(digestsInHand(), start);
      if (digest) void loadActivityRun(runs, digest);
    }
  };

  /// Who the box writes to, by the name its words are headed with above.
  const composerPlaceholder = () =>
    !addingAgent() && !conversationIsUnselected()
      ? `Message ${providerShortName((agentOf(selectedId) || {}).provider)}…`
      : "Send a message to start an agent here…";

  const canAttachSecret = (controller = controllerInFocus()) =>
    secretComposerAvailable(chatRepository.secretAttachments(), controller?.identity?.threadId);

  /// The box you write in, pinned below the conversation instead of sitting at
  /// the end of it. It is a SIBLING of the scroller, so reading back through a
  /// long thread never takes the box off screen, and the growth of a box being
  /// typed into comes out of the thread above rather than pushing its own
  /// bottom edge past the panel.
  ///
  /// The footer carries what moves while an agent works — the runtime, the git
  /// line, what it is observing — and the composer row inside it carries only
  /// the box, which nothing an agent does writes into. A phone's keyboard
  /// dropped swipes and taps while the rail rewrote things around the text
  /// (#138). The runtime reads out over the room the box keeps for it on its
  /// left.
  const composerRowHtml = () =>
    `<div class="rail-footer${resettingConversation ? " rail-clearing" : ""}" id="rail-footer">
      ${railObservationHostHtml()}
      ${railStatusRowHtml()}
      <div id="rail-alerts" data-alert-panel hidden></div>
      <p class="rail-start-error" id="rail-start-error" role="status" hidden></p>
      <div class="chat-recovery" id="rail-chat-recovery"></div>
      <div class="rail-composer" id="rail-composer">${composerHtml({
        inputId: COMPOSER_IDS.input,
        sendId: COMPOSER_IDS.send,
        hintId: COMPOSER_IDS.hint,
        placeholder: composerPlaceholder(),
        glassy: true,
        attachable: true,
        secretAttachable: canAttachSecret(),
        modelMenu: true,
        voice: true,
        canInterrupt: agentCanInterrupt(agentOf(selectedId)),
      })}</div>
      ${railRuntimeHtml()}
    </div>`;

  /// The one thing on the composer a poll can change: whether the send offers
  /// to stop the turn in flight, which moves every time an agent starts or
  /// finishes one. The box itself is never rebuilt for it — a rebuild would
  /// take the draft and the focus with it, mid-sentence. (The placeholder
  /// cannot move under a poll: it says whether there is an agent to talk to,
  /// and gaining one rebuilds the panel around a conversation.)
  /** The agent the panel is about — none while the chooser is up,
   *  whatever bubble is technically still selected behind it. */
  const agentInFocus = () => {
    if (selectedKind !== "agent") return null;
    return entity.executionContext?.agent || agentOf(selectedId);
  };

  const settledAgentInFocus = () => {
    const agent = agentInFocus();
    return agent && !isProvisionalKey(agent.id) ? agent : null;
  };

  const composerDisplayChoice = (agent, settled) => {
    if (resettingConversation || !agent) return newAgentChoice();
    if (!settled) return newAgentChoice();
    return {
      provider: settled.provider || agent?.provider || chosenProviderId(creatable(), NO_AGENT_CHOICE),
      model: settled.requestedModel,
      effort: settled.effort,
    };
  };

  /** The model a recording sent now would reach. */
  const voiceRecipient = (controller) => {
    const settled = controller.choice();
    const { provider, model } = composerDisplayChoice(agentInFocus(), settled);
    return { provider, model: model || settled.activeModel };
  };

  const syncComposerDraft = () => {
    composerControl?.syncDraft();
    replyComposer?.sync(composerController.readDraft().reply);
  };

  const newAgentRefusal = () => agentInFocus() ? "" : catalogForProvider(creatable(), newAgentChoice().provider).unavailableReason;

  const syncComposerBlock = () => {
    const reason = newAgentRefusal();
    composerControl.setBlocked(reason || composerController?.choice().pending, reason ? "" : "Applying model…");
  };

  const syncComposer = () => {
    syncComposerDraft();
    if (composerControl) {
      composerControl.setCanInterrupt(agentCanInterrupt(agentInFocus()));
      syncComposerBlock();
      composerControl.setSecretAttachable(canAttachSecret(composerController));
    }
    syncChatStartError();
    syncChatRecovery();
    if (!composerModelMenu) return;
    const agent = agentInFocus();
    const settled = composerController?.choice();
    const choice = composerDisplayChoice(agent, settled);
    const rejectedModel = resettingConversation ? "" : agent?.rejected_model;
    composerModelMenu.set(
      catalog, choice.provider, choice, settled?.activeModel, settled?.activeEffort, rejectedModel,
    );
  };

  const syncChatStartError = () => {
    const status = host.querySelector("#rail-start-error");
    if (!status) return;
    const error = resettingConversation ? "" : agentStartFailure(agentInFocus());
    if (status.textContent !== error) status.textContent = error;
    const hidden = !error;
    if (status.hidden !== hidden) status.hidden = hidden;
  };

  const syncChatRecovery = () => {
    const recoveryHost = host.querySelector("#rail-chat-recovery");
    if (!recoveryHost || awaitedComposer) return;
    const controller = composerController || controllerInFocus();
    setMotionRowHtml(recoveryHost, chatRecoveryHtml(controller));
    recoveryHost.querySelectorAll(".chat-recovery-entry button").forEach((button) => {
      button.onclick = async () => {
        const operationId = button.closest("[data-operation]").dataset.operation;
        const recovery = controller.recoveries().find((row) => row.operationId === operationId);
        if (!recovery || recovery.retrying) return;
        try {
          if (button.dataset.recoveryAction === "dismiss") {
            button.disabled = true;
            await controller.dismissOperation(operationId);
            return;
          }
          await controller.retryOperation(operationId, {
            beforeRetry: recoveryNeedsRefresh(recovery) ? refresh : undefined,
            retryCreation: (submission) => {
              assertNewAgentName();
              return postProvisional(controller, submission, { retry: true });
            },
          });
          await refresh();
        } catch (error) {
          notifyError("Could not retry the message", error.message);
          syncChatRecovery();
        }
      };
    });
  };

  /** What the composer's model menu is editing: the open agent's own choice —
   *  its harness names the catalog — or, before there is an agent, what the
   *  first send will create one with. */
  const composerChoice = () => {
    const agent = agentInFocus();
    if (!agent) return newAgentChoice();
    const choice = controllerForAgent(agent).choice();
    return { provider: choice.provider || agent.provider, model: choice.requestedModel, effort: choice.effort };
  };

  const activeModelOf = (agent) => (agent ? controllerForAgent(agent).choice().activeModel : "");

  /** A model or effort picked from that menu.
   *
   *  With an agent it is the entity's persisted choice, which the NEXT start
   *  spends — the session running right now is never touched, which is what
   *  makes the menu safe to press mid-turn. With none there is nothing on the
   *  bridge to write to yet, so it waits for the send that creates one. */
  const chooseModel = async (next) => {
    const agent = settledAgentInFocus();
    if (!agent) {
      if (!resettingConversation) writeNewAgentWork("role", "");
      writeNewAgentChoice(next);
      return;
    }
    const controller = controllerForAgent(agent);
    const choosing = controller.chooseModel(next);
    await runOptimistic({
      scope: pendingAgentsScope(),
      records: [patchRecord(agent.id, { model: next.model, effort: next.effort })],
      call: () => choosing,
      failureSummary: "Could not set the model",
    });
    await refresh();
  };

  function quotedAuthor(message) {
    if (message.from_webhook) return "Webhook";
    if (message.from_build) return "Build";
    const sender = message.from_agent;
    if (sender) return conversationAgentLabels()[sender.id] || sender.name || "Agent";
    return message.role === "user" ? "You" : speakerName(agentOf(selectedId));
  }

  function pressedReply(target) {
    const reply = target.closest?.("[data-reply-to]");
    if (reply) {
      selectMessageReply(reply.dataset.replyTo);
      return true;
    }
    const quote = target.closest?.("[data-quote-jump]");
    if (!quote || quote.closest("[data-alert-answer]")) return false;
    void goToAlertMessage({ sequence: Number(quote.dataset.quoteJump) });
    return true;
  }

  function selectMessageReply(id) {
    const message = paintedThreadItems.find(item => item.type === "message" && item.data.id === id)?.data;
    if (!message || !composerController?.canReply()) return;
    const author = quotedAuthor(message);
    replyComposer?.choose({
      message_id: id, sequence: message.sequence, author,
      excerpt: replyExcerpt(message.body, message.attachments, conversationPlace(), undefined, message.secrets),
    });
  }

  const wireTimeline = (body) => {
    const controller = controllerInFocus();
    // The conversation these tiles were drawn from, so that opening another one
    // does not point a file still being read at it.
    const drawnFrom = { ...controller.identity, deviceId: context.deviceId };
    wireExpansionReveal(body);
    wireThreadAttachments(
      body,
      (path, how) => fetchThreadAttachment(
        chatRepository.currentCall(),
        drawnFrom.entityId,
        path,
        bridgeCapabilities(context.deviceId)?.threads?.attachmentChunks === true,
        drawnFrom,
        how,
      ),
      controller.threadState,
      { openerFor: (path) => assetOpener(context.deviceId, threadAttachmentAsset(drawnFrom, path)) },
    );
    wireThreadRevisionLinks(body, (revisionId) =>
      revisionContents(controller.identity.entityId, revisionId, chatRepository.currentCall(), { deviceId: context.deviceId, ...controller.identity }));
    wireThreadLinks(body, openLink);
    wireThreadSentMessages(body, controller.threadState);
    wireThreadArrivals(body, controller.threadState);
    wireThreadPostActions(body, (request) => actOnQueuedPost(controller, request),
      (error) => notifyError("Could not update the message", error.message));
    wireThreadOptions(body, (choice) => choose(choice).catch((error) => {
      notifyError("Choice failed", error.message);
      throw error;
    }), controller.threadState, () => {
      if (controllerInFocus() === controller) paintChat();
    });
    // Delegated, because the row a press lands on is redrawn under it: the
    // scroller outlives every repaint, and the heading identifies its run.
    body.onclick = (event) => {
      if (pressedReply(event.target)) return;
      const retry = event.target.closest?.("[data-activity-retry]");
      if (retry) {
        event.preventDefault();
        retryActivityRun(retry.dataset.activityRetry);
        return;
      }
      if (jumpToUserMessage(event, { reveal: drawDownTo, load: userMarkJump.to, arrived: userMarkJump.cancel })) return;
      if (event.target.closest?.("[data-history-check]")) {
        checkForEarlierMessages();
        return;
      }
      if (event.target.closest?.(".thread-earlier")) {
        showEarlierEntries();
        return;
      }
      const run = pressedActivityRun(event.target);
      if (!run) return;
      const { key, toggle } = run;
      toggle.focus({ preventScroll: true });
      pressActivityRun(key);
    };
  };

  async function actOnQueuedPost(controller, { action, operationId, body, sequence }) {
    if (action === "retry") return controller.retryCachedPost(operationId);
    if (action === "dismiss-failed") return controller.resolveFailedPost({ operationId, sequence, edit: false });
    if (action === "edit-failed") return editFailedPost(controller, { operationId, sequence });
    if (action === "copy-edit") {
      if (!controller.copyLostPostEditToDraft(operationId)) throw new Error("Clear the composer draft before copying the edit.");
      repaintLostPostEdit(controller);
      return true;
    }
    const address = conversationRecordAddress(cacheScope, controller.identity);
    if (!address) return false;
    const result = action === "edit"
      ? await editPendingPost(address, operationId, body)
      : await deletePendingPost(address, operationId);
    if (action === "edit" && !result.applied) {
      controller.preserveLostPostEdit(operationId, body);
      repaintLostPostEdit(controller);
    }
    return result.applied;
  }

  /// The words go back in the box and the caret after them. A reader who moved
  /// to another conversation meanwhile keeps the focus they have.
  async function editFailedPost(controller, { operationId, sequence }) {
    // The words would come back to a box the recording stands in.
    if (composerController === controller && composerControl?.holdsRecording()) {
      throw new Error("Send or discard the recording before editing this message");
    }
    const restored = await controller.resolveFailedPost({ operationId, sequence, edit: true });
    if (!restored || controllerInFocus() !== controller) return restored;
    syncComposerDraft();
    composerControl?.focus();
    return restored;
  }

  function repaintLostPostEdit(controller) {
    if (controllerInFocus() !== controller) return;
    paintedChat = null;
    paintChat();
  }

  /// Wire the pinned box. `panel` rather than the composer row itself, so a file
  /// dropped anywhere on the conversation lands in the tray — the gesture aims
  /// at the agent, not at a 40px strip.
  const wireComposer = (panel) => {
    if (rememberedConversationIsLoading()) {
      awaitedComposer = mountAwaitedComposer(panel, { ids: COMPOSER_IDS, agentKey: awaitedKey(selectedId) });
      disposeComposerClearance = mountComposerClearance(panel);
      return;
    }
    const controller = controllerInFocus();
    composerController = controller;
    bindSecretMetadata(controller);
    const binding = controller.bindDraft();
    const secretProjectId = entity.projectId || projectOfRail(context, projectId);
    if (context.secretMetadataCache && typeof context.secretMetadataCache.upsert === "function" && secretProjectId) {
      const secretService = createSecretDraftService({
        deviceId: context.deviceId,
        creator: "device_user",
        projectId: secretProjectId,
        environmentId: () => secretEnvironmentId,
        recipient: () => {
          const identity = controller.identity;
          if (!identity.agentId || !identity.threadId) throw new Error("Start this agent before attaching a secret");
          return {
            ownerId: identity.entityId,
            agentId: identity.agentId,
            conversationId: identity.conversationId,
            generation: identity.threadId,
            draftId: identity.draftId || null,
          };
        },
        capabilities: () => bridgeCapabilities(context.deviceId).secrets,
        cachedSupport: () => chatRepository.secretAttachments() === true,
        deviceTransportPublicKey: () => App.devices.find((device) => device.id === context.deviceId)?.transport_public_key_b64 || "",
        call: (...args) => chatRepository.currentCall()(...args),
        draft: controller.secretDraft(),
        metadata: context.secretMetadataCache,
        active: () => chatRepository.active,
      });
      composerSecrets = createSecretComposer({
        service: secretService,
        environmentAvailable: () => Boolean(secretEnvironmentId),
        onChange: () => composerControl?.refreshSecrets(),
        onError: (error) => notifyError("Secret failed", error.message),
      });
    }
    composerControl = wireThreadComposer(panel, {
      ids: COMPOSER_IDS,
      readDraft: binding.readDraft,
      writeDraft: binding.writeDraft,
      writeDraftInput: binding.writeDraftInput,
      readAttachments: binding.readAttachments,
      writeAttachments: binding.writeAttachments,
      submissionOwnsDraft: true,
      viewingContext: controller.bindDraftContext(composerViewingContext, { share: contextShare }),
      secretComposer: composerSecrets,
      secretAttachable: canAttachSecret(controller),
      // Attaching lands the bytes before the message names them — which needs a
      // conversation to store them against, so it adopts exactly as sending
      // does: choosing a file for a message is the same intent, one keystroke
      // earlier.
      upload: async (file, contentBase64, transfer) => {
        if (resettingConversation) throw new Error("Choose the fresh conversation before attaching files");
        const call = chatRepository.currentCall();
        const entityId = await ensureEntity(call);
        // currentCall() is pinned to the adopting session for posts. A
        // resumable transfer instead follows this device through reconnects.
        return uploadAttachment(context.deviceId, transfer ? context.call : call, {
          entity_id: entityId, agent_id: controller.identity.agentId, ...threadGenerationParam(controller.identity.threadId),
        }, file, contentBase64, transfer);
      },
      onSubmit: (message, attachments, options) => sendFrom(controller, message, attachments, options),
      onInterrupt: () => {
        const { entityId, agentId, conversationId } = controller.identity;
        return chatRepository.currentCall()("agent.interrupt", {
          entity_id: entityId,
          agent_id: agentId,
          conversation_id: conversationId,
          ...threadGenerationParam(controller.identity.threadId),
        });
      },
      onError: (error) => notifyError("Message failed", error.message),
      // The controller outlives the ids a new conversation is given, so the
      // recording made before the first message is still this conversation's.
      voice: {
        key: controller,
        deviceId: context.deviceId,
        availability: (models) => voiceAvailability(models, voiceRecipient(controller)),
      },
    });
    replyComposer = mountReplyComposer(panel.querySelector(`#${COMPOSER_IDS.input}`), reply => controller.writeDraft({ reply }));
    composerModelMenu = mountComposerModelMenu(panel, {
      ids: COMPOSER_IDS,
      onChoose: chooseModel,
      onOpen: () => modelPickerOpened(context.deviceId),
      cacheKey: conversationKey(controller),
    });
    unsubscribeComposerController?.();
    let repliesEnabled = controller.canReply();
    unsubscribeComposerController = controller.subscribe(() => {
      syncComposer();
      if (repliesEnabled === controller.canReply()) return;
      repliesEnabled = controller.canReply();
      paintChat();
    });
    mountSurfaces(panel);
    syncComposer();
    openEnvironmentSecretIntent();
    syncSurfaces();
    disposeComposerClearance = mountComposerClearance(panel);
    adoptAwaitedWords(panel, controller);
  };

  /** A surface row's model as the catalog names it, for the harness the row
   *  says it runs on — a Build agent's own (#226) — else the agent in focus's. */
  const surfaceModelLabel = (modelId, providerId = agentInFocus()?.provider || "") =>
    activeModelLabel(catalog, providerId, modelId);

  /// A reference from a surface points at a call, and a call folded into a shut
  /// run has no row to point at — so the run it sits in is opened first, and
  /// waited for: the half of a cut run the window never held is a fetch away,
  /// and reaching for the row before it lands finds nothing.
  const openRunHolding = async (body, sequence) => {
    const runKey = runKeyHolding(body, sequence);
    if (!runKey || activityRunOpenKeysAt(body, runKey).length) return;
    await pressActivityRun(runKey);
  };

  /// The run a sequence is folded into: the one the held items say owns it,
  /// or, for a sequence they do not hold, the run whose cut half reaches over
  /// it. Nothing for a sequence that is a row of its own.
  const runKeyHolding = (body, sequence) => {
    const key = paintedEntryKeyOf(Number(sequence));
    if (key === null) return cutRunKeyAt(body, sequence);
    return activityRunDrawn(body, key) ? key : null;
  };

  const surfaceViewerCallbacks = () => ({
    modelLabel: surfaceModelLabel,
    onOpenBuildAgent: (where) => openBuildAgent(where),
    hereEntityId: () => entity.entityId || null,
    onOpenThreadItem: async (sequence) => {
      const body = host.querySelector("#rail-body");
      drawDownTo(sequence);
      await openRunHolding(body, sequence);
      if (revealThreadSequence(body, sequence)) return;
      notifyError(
        "That call is not in the loaded conversation",
        "Scroll back to load older items, then press the row again.",
      );
    },
  });

  const surfacesSeen = () => {
    const agent = agentInFocus();
    const live = agent && agent.surfaces;
    const generation = surfaceSessionGeneration(agent?.surface_session_generation);
    if (live) return { surfaces: live, generation, at: Date.now() };
    if (agent && seededSurfaces?.generation === generation) return seededSurfaces;
    return { surfaces: null, generation, at: Date.now() };
  };

  /** Everything the conversation's … offers, in sections (#124): whichever
   *  surfaces this agent has opened, then the conversation's two settings —
   *  how much of the thread to draw, and when it compacts. What the agent
   *  opened comes first because it is what a menu on a conversation is opened
   *  FOR; the settings sit under it as settings do, each under its own name,
   *  and the group of surfaces is absent when there are none. The switches are
   *  always there, which is what makes the menu itself always there — it used
   *  to vanish with the last surface, and the toggle has to be reachable from
   *  a conversation that has none. */
  const surfaceMenuGroupsInFocus = () => [
    surfaceMenuGroup(surfacesWithTasks(surfacesSeen().surfaces)),
    detailMenuGroup(conversationDetail()),
    compactionMenuGroupInFocus(),
    conversationMenuGroup(),
  ].filter(Boolean);

  /** The conversation's own verbs, in the order they are reached for: what the
   *  agent may use, and starting over. */
  const conversationMenuGroup = () => {
    const options = [renameAgentMenuOption(), secretsMenuOption(), clearConversationMenuOption()].filter(Boolean);
    return options.length ? { id: "conversation", label: "Conversation", options } : null;
  };

  const renameAgentMenuOption = () => settledAgentInFocus() && entity.entityId && canRenameAgent(context.deviceId) && ({
    id: RENAME_OPTION, label: "Edit agent", description: "",
  });

  const editAgentInFocus = () => {
    const agent = settledAgentInFocus();
    if (!agent || !entity.entityId) return;
    openAgentEditor({ ...rosterOwner(), agentId: agent.id, name: headWho(agent), provider: agent.provider,
      projectId: entity.projectId || context.projectId, projectBadge: standingProjectBadge(),
      project: projectName, isProjectAgent: isProjectPin(agent) }, {
      capture: records.rowWrite,
      call: (method, params) => chatRepository.currentCall()(method, params),
      restoreFocus: () => host.querySelector(`${SURFACE_MENU_SELECTOR} .caret`),
    });
  };

  const secretsMenuOption = () => grantsCanOpen() && ({
    id: SECRETS_OPTION, label: "Secrets", description: "Secrets this agent can use",
  });

  const clearConversationMenuOption = () => {
    if (!resetSupported || !settledAgentInFocus() || !entity.entityId || resettingConversation) return null;
    return { id: CLEAR_OPTION, label: "Clear conversation", description: "Delete everything and start fresh", danger: true };
  };

  /** The menu's fixed verbs, by the id their row carries. */
  const conversationVerbs = {
    [RENAME_OPTION]: editAgentInFocus,
    [SECRETS_OPTION]: () => openGrants(),
    [CLEAR_OPTION]: () => void beginConversationReset(),
  };

  const beginConversationReset = async () => {
    const agent = settledAgentInFocus();
    if (!agent || resettingConversation) return;
    const controller = controllerForAgent(agent);
    const identity = controller.identity;
    const confirmed = await confirmAction({
      title: "Clear this conversation?", danger: true, confirmLabel: "Choose fresh conversation",
      intro: "Everything in it is removed and a new one starts.",
      warnings: ["This cannot be undone."],
      actions: ["Stop the current agent and remove everything in this conversation.", "Choose the harness and settings for its replacement."],
    });
    if (!confirmed || !standing() || selectedId !== agent.id) return;
    const threadId = identity.threadId || await cachedConversationThreadId(bindConversationCache().address());
    resettingConversation = { agent, identity, threadId, detail: conversationDetail(),
      maxContextTokens: agent.max_context_tokens ?? null, choice: creationChoice({
        provider: agent.provider, model: controller.choice().requestedModel || "", effort: controller.choice().effort || "",
      }) };
    selectKind("add");
    paintPanel();
  };

  const cancelConversationReset = () => {
    if (!resettingConversation) return;
    const agentId = resettingConversation.agent.id;
    resettingConversation = null;
    selectKind("agent");
    chooseAgent(agentId);
    paintedChat = null;
    paintPanel();
  };

  const completeConversationReset = async (button) => {
    const reset = resettingConversation;
    if (!reset || button.disabled || newAgentRefusal()) return;
    button.disabled = true;
    try {
      const answer = await chatRepository.clearConversation(reset.identity, reset.threadId,
        (call) => call("conversation.reset", conversationResetParams(reset, context, entity)));
      await applyConversationReset({ deviceId: context.deviceId, active: cacheScope?.active || standing }, answer);
      if (!standing()) return;
      chatRepository.observeThreadGeneration(reset.identity.conversationId, answer.thread_id, answer.thread_generation_revision);
      await detailRecord(reset.identity.conversationId).write(detailToRecord(reset.detail));
      cancelConversationReset();
      await refresh();
    } catch (error) {
      if (standing()) notifyCommandFailure(error, "Could not clear the conversation", "Update this computer's Build bridge to clear conversations.");
    } finally {
      if (button.isConnected) button.disabled = false;
    }
  };

  const paintResetChooser = (body) => {
    const reset = resettingConversation;
    const chosen = newAgentChoice().provider;
    const providers = pickerProviders(chosen);
    const offer = JSON.stringify([chosen, harnessPickerKey(providers)]);
    if (body.dataset.resetProvider === offer) return;
    body.innerHTML = `<div class="rail-newagent rail-reset-choice">
      <p>Choose the fresh conversation</p>
      ${harnessPickerHtml(providers, chosen)}
      <label>Detail <select data-clear-detail aria-label="Fresh conversation detail">
        ${freshDetailOptions.map(({ value, label, detail }) => {
          const selected = detail.activity === reset.detail.activity && detail.otherAgents === reset.detail.otherAgents;
          return `<option value="${value}"${selected ? " selected" : ""}>${label}</option>`;
        }).join("")}
      </select></label>
      <label>Compact at <select data-clear-compact aria-label="Fresh conversation compact at">
        ${compactionMenuOptions({ ...reset.agent, max_context_tokens: reset.maxContextTokens }, bridgeCapabilities(context.deviceId).compaction).map((option) => `<option value="${esc(option.id)}"${option.selected ? " selected" : ""}${option.disabled ? " disabled" : ""}>${esc(option.label)}</option>`).join("")}
      </select></label>
      <p class="dim">Model and effort are selected below.</p>
      <div class="row"><button class="btn" data-clear-cancel>Cancel</button>
        <button class="btn primary danger" data-clear-start>Clear and start fresh</button></div>
    </div>`;
    body.dataset.resetProvider = offer;
    body.querySelector("[data-clear-start]").disabled = Boolean(newAgentRefusal());
    body.querySelector("[data-clear-detail]").onchange = (event) => {
      reset.detail = freshDetailOptions[event.target.selectedIndex].detail;
    };
    body.querySelector("[data-clear-compact]").onchange = (event) => {
      reset.maxContextTokens = compactionLimitOfOptionId(event.target.value).maxContextTokens;
    };
    body.querySelector("[data-clear-cancel]").onclick = cancelConversationReset;
    body.querySelector("[data-clear-start]").onclick = (event) => void completeConversationReset(event.target);
    wireHarnessChooser(body);
  };

  /** The compaction group for a settled agent with a conversation to set.
   *  Its selected row comes from the digest, including before greeting. */
  const compactionMenuGroupInFocus = () => {
    const agent = settledAgentInFocus();
    if (!agent || !entity.entityId) return null;
    return compactionMenuGroup(agent, bridgeCapabilities(context.deviceId).compaction);
  };

  /** The activity panel hangs under the head, over the conversation. Its host
   *  is no part of the footer, so it outlives a change of conversation. */
  const activityHost = (panel) => {
    const standingHost = panel.querySelector(`#${RAIL_ACTIVITY_ID}`);
    if (standingHost) return standingHost;
    const activity = document.createElement("div");
    activity.id = RAIL_ACTIVITY_ID;
    panel.insertBefore(activity, panel.querySelector("#rail-body"));
    return activity;
  };

  const mountSurfaces = (panel) => {
    const observationHost = panel.querySelector(`#${RAIL_OBSERVATION_ID}`);
    if (!observationHost) return;
    observationBlock = mountAgentObservation(observationHost);
    // The tasks are a surface kind now (#34), so this supplies rows rather
    // than drawing a block of its own. It reads a different source from the
    // rest — the project's cached task list, not the agent digest — which is
    // why it is mounted beside them and merged in at paint.
    tasksBlock = mountAgentTasks({
      deviceId: context.deviceId,
      projectId: context.projectId,
      onChanged: () => {
        syncSurfaces();
        paintSurfaceMenu();
      },
    });
    surfacesBlock = mountAgentActivity(activityHost(panel), { key: conversationKey(), ...surfaceViewerCallbacks() });
  };

  const disposeSurfaces = () => {
    closeSurfaceOverlay();
    tasksBlock?.dispose();
    tasksBlock = null;
    observationBlock?.dispose();
    observationBlock = null;
    if (!surfacesBlock) return;
    surfacesBlock.dispose();
    surfacesBlock = null;
  };

  /** The agent digest's surfaces with this agent's tasks merged in. Merged
   *  here rather than in the digest because they come from a different place
   *  and a different push: the project's cached task list. An agent holding
   *  and tracking nothing adds nothing, so no pill appears. */
  const surfacesWithTasks = (surfaces) => {
    const focusId = agentInFocus()?.id || null;
    const merged = { ...(surfaces || {}) };
    tasksBlock?.follow(focusId);
    const tasks = tasksBlock?.entriesFor(focusId, agentIsRunning(agentInFocus()));
    if (tasks) merged[TASKS_ENTRY_KIND] = tasks;
    // The Build agents this agent made (#216): another source again, the
    // project's cached rows, drawn in the Agents panel beside the sub-agents.
    const made = lineage.buildAgentsFor(focusId);
    if (made) merged[BUILD_AGENTS_KEY] = made;
    return tasks || made ? merged : surfaces;
  };

  /** A read of who made whom landed: every place the rollup or the Build
   *  agents are drawn. */
  const lineageMoved = () => {
    if (!standing()) return;
    syncSurfaces();
    paintSurfaceMenu();
    paint();
  };

  /** A press on a Build agent in the Agents panel opens its chat: here, when
   *  it is on this rail's own work item, else the conversation it lives in —
   *  its workspace's, or the project's. The host takes that conversation and
   *  the page stays where it is (#1667); a rail with no host goes to its page.
   *  A row with none of the three is not pressable (#223: a branch's agent is
   *  pressable on that branch's rail). */
  const openBuildAgent = (where) => {
    if (where.entityId && where.entityId === entity.entityId) {
      openAgent(where.agentId);
      paint();
      return;
    }
    const route = buildAgentChatRoute(where, { deviceId: context.deviceId, projectId: lineageProjectId });
    if (route) openElsewhere(route);
  };

  const syncSurfaces = () => {
    if (!surfacesBlock || !observationBlock) return;
    const seen = surfacesSeen();
    surfacesBlock.set(surfacesWithTasks(seen.surfaces), seen.at);
    // The observation panel reads the checklist out of the digest's own
    // payload; the tasks are none of its business.
    observationBlock.set(seen.surfaces, {
      generation: seen.generation,
      working: agentInFocus()?.working === true,
    });
    syncSurfaceOverlay();
  };

  /** The menu is kept within the panel: on a phone the panel stops on the
   *  bubble strip, which is drawn over it and would cover the menu's tail. */
  const paintSurfaceMenu = () => {
    if (!standing()) return;
    const region = host.querySelector(SURFACE_MENU_SELECTOR);
    if (!region) return;
    closeSurfaceMenu = mountMenuIfChanged(region, surfaceMenuHtml(surfaceMenuGroupsInFocus()), {
      onChoose: chooseFromSurfaceMenu,
      keepWithin: () => host.querySelector("#rail-panel"),
    });
  };

  /** What the open conversation brings the reader, as its bell draws it: null
   *  where no level can be set, and undefined while the agent or its device's
   *  record is still being read from the cache. */
  const levelInFocus = () => {
    const agent = settledAgentInFocus();
    if (!agent) return rememberedConversationIsLoading() ? undefined : null;
    return onDevice(() => (levelPlace(agent) ? atShownLevel(agent).level : null));
  };

  /** The watch switch (#65), for a device that keeps no levels. */
  const watchInFocus = () => (settledAgentInFocus() && !keepsAlerts(context.deviceId) ? watchState : null);

  const paintLevelBell = () => {
    const region = standing() && host.querySelector(HEAD_MENUS_SELECTOR);
    if (!region) return;
    if (levelBell?.host !== region) {
      levelBell?.close();
      levelBell = mountLevelBell(region, {
        onPick: chooseAttentionLevel,
        onWatch: () => void watchSwitch.press(),
        placement: { keepWithin: () => host.querySelector("#rail-panel") },
      });
    }
    levelBell.update(levelInFocus(), watchInFocus());
  };

  const paintInboxPin = () => {
    const region = standing() && host.querySelector(HEAD_MENUS_SELECTOR);
    if (!region) return;
    const agent = settledAgentInFocus();
    syncInboxPinButton(region, agentPlace(agent), agent);
  };

  const paintHeadMenus = () => {
    paintInboxPin();
    paintLevelBell();
    paintSurfaceMenu();
  };

  const closeHeadMenus = () => {
    closeSurfaceMenu?.();
    levelBell?.close();
  };

  /** One menu, four kinds of choice: a conversation verb acts on it, a detail
   *  switch changes the timeline, a compaction row is when
   *  the conversation compacts, a surface kind opens what the agent made. */
  const chooseFromSurfaceMenu = (optionId) => {
    const detail = toggledDetail(conversationDetail(), optionId);
    const compaction = compactionLimitOfOptionId(optionId);
    if (Object.hasOwn(conversationVerbs, optionId)) conversationVerbs[optionId]();
    else if (detail) chooseDetail(detail);
    else if (compaction) return chooseCompaction(compaction.maxContextTokens);
    else openSurfaceOverlayForKind(optionId);
  };

  const chooseAttentionLevel = (level) => {
    const place = levelPlace(settledAgentInFocus());
    if (place) void pickLevel(place, level);
  };

  const chooseCompaction = (maxContextTokens) => {
    const agent = settledAgentInFocus();
    if (!agent || !entity.entityId) return false;
    return compactionChoice.choose({ entityId: entity.entityId, agent, maxContextTokens });
  };

  // Keep the menu responsive to a second press while the first write is in
  // flight. The thread repaints from the newest committed preference.
  const chooseDetail = (detail) => {
    const id = conversationDetailId();
    chosenDetails.set(id, detail);
    void detailRecord(id).write(detailToRecord(detail));
    paintSurfaceMenu();
  };

  const openSurfaceOverlayForKind = (kind) => {
    closeSurfaceOverlay();
    surfaceOverlay = openSurfaceOverlay(kind, {
      ...surfaceViewerCallbacks(),
      cacheKey: key,
      host: host.querySelector("#rail-panel"),
      onClose: () => {
        surfaceOverlay = null;
      },
    });
    syncSurfaceOverlay();
  };

  const syncSurfaceOverlay = () => {
    if (!surfaceOverlay) return;
    surfaceOverlay.set(surfacesWithTasks(surfacesSeen().surfaces));
  };

  const closeSurfaceOverlay = () => {
    if (!surfaceOverlay) return;
    surfaceOverlay.close();
    surfaceOverlay = null;
  };

  /** A reference in the conversation goes where it points, as far as the
   *  work-item surfaces can take it. */
  const openLink = (link) => {
    if (link.task_id || link.plan_id) go({ name: "task", projectId: entity.projectId, id: link.task_id || link.plan_id });
  };

  /// Tell the daemon how much of this agent's conversation has been read, and
  /// how much of it this panel was ever sent.
  ///
  /// Reading is per MESSAGE: what the reader's viewport reached is what clears,
  /// so a glance at the top of a long thread clears the top of it and the rest
  /// goes on waiting. The end of the scroller is the end of a WINDOW, though —
  /// a long conversation arrives as a page of its newest items — so the floor
  /// of that window goes with the report. Without it the daemon reads the whole
  /// conversation through, clearing the badge for a message waiting a hundred
  /// items back that this panel never received and nobody ever saw.
  ///
  /// A scroll gesture fires this many times over, so a report that says what
  /// the last one said is never made.
  const reportRead = (body) => {
    // Shown is not read: a window left showing a chat overnight must not mark
    // what agents post, nor keep the user's session alive. What is on screen
    // is reported when the user comes back (readerPresence.js).
    const agent = agentInFocus();
    const controller = controllerForAgent(agent);
    if (!controller || !threadReaderIsHere({ ...controller.identity, deviceId: context.deviceId })) return;
    const thread = threadFor();
    // The drawn rows are all `readThroughSequence` can ask, so the items this
    // view left out are folded back in: a reader who has scrolled past where a
    // hidden item would have been has read it, and without this the cursor
    // would stall under a conversation whose tail is activity.
    //
    // One reading serves both the marker and the report: they are the same
    // question. The marker still anchors on agent MESSAGES alone, and the walk
    // stops at the first drawn row the reader has not reached, so nothing a
    // view hides can carry the line past something they have yet to read.
    const read = readThroughHiddenItems(readThroughSequence(body), threadItems(thread).filter(isWireItem), conversationDetail());
    unreadFrom = unreadLineFor(thread, read);
    if (!hasReadProgress(agent, read)) return;
    if (!controller.identity.entityId || !controller.identity.agentId) return;
    // The floor is where what the reader was shown starts: the top of the drawn
    // slice when it cuts the window, else the window's own. With no cursor in
    // hand (#1211) nothing says the rows above the viewport were ever seen, so
    // the report starts at the first row on screen and the daemon's guard
    // refuses it while anything older is still unread.
    const floor = agentReadCursor(agent) === null
      ? firstSequenceInView(body) ?? read
      : timelineSlice.drawnFloor() ?? threadCache.windowFloorSequence();
    void readReporter.report(read, floor, () => markSeen(
      controller.identity.entityId, controller.identity.agentId, floor, read, controller.identity.threadId, cacheScope?.deviceId,
    ), () => agentReadCursor(agentOf(controller.identity.agentId)) ?? undefined);
  };

  // ---- sending --------------------------------------------------------------

  const routeOwner = (route) => context.kind === "branch" && route?.kind === "branch" && !route.runId
    ? null : route?.entityId;

  const ensureConversationOwner = (call) => {
    if (ensuringConversation) return ensuringConversation;
    const requested = railContext.ensureConversation(call);
    if (!requested) return null;
    ensuringConversation = Promise.resolve(requested).then((answer) => {
      const entityId = answer?.entity_id || answer?.run_id;
      if (!entityId) throw new Error("workspace.ensure_conversation did not return an entity id");
      entity = { ...entity, entityId, chatCapable: true };
      return entityId;
    }).catch((error) => {
      ensuringConversation = null;
      throw error;
    });
    return ensuringConversation;
  };

  const adoptOwner = (call, route) => {
    const adopt = adoptingCall(call, entity.worktreeId ? entity : route || entity);
    return adopt ? adopt.adopt() : entity.entityId || route?.entityId;
  };

  /** The entity a message is posted to, adopting the checkout first when Build
   *  owns nothing here yet — an agent needs an owner for `done` to report to. */
  const ensureEntity = async (call) => {
    const route = workItemRoute || (!entity.entityId && await readWorkItemRoute());
    if (entity.entityId && !entity.adoptable) return entity.entityId;
    const owner = routeOwner(route) || ensureConversationOwner(call) || adoptOwner(call, route);
    if (!owner) throw new Error("Could not find the work item for this chat");
    return owner;
  };

  const repaintComposerFromDraft = () => {
    const panel = host.querySelector("#rail-panel");
    if (!panel) return;
    panel.dataset.body = "";
    paintPanel();
  };

  const restoreSubmissionDraft = (controller, submission, error) => {
    const restored = controller.restoreRejected(submission, error);
    if (!standing() || controllerInFocus() !== controller) return;
    if (restored === "restored") repaintComposerFromDraft();
    else syncChatRecovery();
  };

  const refreshAfterSend = async () => {
    try {
      await refreshFeed();
      await refresh();
    } catch (error) {
      if (standing()) notifyError("Could not refresh the conversation", error.message);
    }
  };

  const renameAgentIdentity = (fromAgentId, toAgentId, controller) => {
    if (!fromAgentId || !toAgentId || fromAgentId === toAgentId) return;
    const renamedAgentIsSelected = selectedId === fromAgentId;
    if (threadAgentId === fromAgentId) threadAgentId = toAgentId;
    const fromFaceKey = faceKey("agent", fromAgentId);
    const toFaceKey = faceKey("agent", toAgentId);
    const face = faces.get(fromFaceKey);
    if (face) {
      faces.set(toFaceKey, face);
      faces.delete(fromFaceKey);
    }
    const strip = host.querySelector(".rail-strip");
    if (strip) rekeyEntry(strip, fromFaceKey, toFaceKey);
    if (renamedAgentIsSelected) chooseAgent(toAgentId, { recordRoute: true });
    adoptPanelBody(renamedAgentIsSelected ? controller : null);
  };

  /** Put an agent on this entity's message, and say which agent got it.
   *
   *  The daemon answers a start before the harness exists and need not name the
   *  agent it opened; the entity does, on its next answer, so a reply without
   *  one — or no reply at all, when the start outlives the timer — is read
   *  there instead. */
  const wakeAgent = async (submission) => {
    const { entityId, agentId } = submission.address;
    const started = await replyOrNothing(submission.call("agent.start", { id: entityId, agent_id: agentId, ...threadGenerationParam(submission.address.threadId) }));
    if (started && started.agent_id && started.agent_id !== agentId) {
      throw new Error("agent.start answered for a different agent");
    }
    return agentId;
  };

  /** The state a row wears from the moment a session is asked for until the
   *  entity answers — one record, whichever verb asked: the Resume press or
   *  the message that wakes the agent behind it. */
  const startingRecord = (agentId) =>
    patchRecord(agentId, { state: AGENT_STARTING }, { scope: pendingAgentsScope(), clearedBy: agentSessionAnswered });

  const projectWorkerCreationParams = (workerCreation) => {
    if (!workerCreation) return {};
    if (!bridgeCapabilities(context.deviceId).agents?.projectWorkers) {
      throw new Error("Update this device to use project workers.");
    }
    return { project_role: "worker" };
  };

  const refreshCompleteRoster = () => entity.kind === "project" && entity.pinnedAgentId
    ? syncProjectAgents({ deviceId: context.deviceId, entityId: entity.entityId,
      capabilities: () => bridgeCapabilities(context.deviceId), call: chatRepository.currentCall(), active: standing }).catch(() => null)
    : Promise.resolve();

  /** Ask for the roster an awaited agent should be on. Its answer lands in the
   *  cache, which is where the rail reads it. */
  const requestRoster = () =>
    Promise.all([refreshCompleteRoster(), refreshFeed(context.deviceId)]).catch(() => null);

  const createAgentWithMessage = (controller, submission, { retry = false } = {}) => {
    const provisionalAgentId = provisionalKey("agent");
    const provisionalMessageKey = provisionalKey("message");
    const selectedBeforeCreate = selectedId;
    const kindBeforeCreate = selectedKind;
    const choice = creationChoice(submission.creationChoice);
    const provisionalAgent = {
      id: provisionalAgentId,
      ordinal: visibleAgents().length + 1,
      provider: choice.provider,
      model: choice.model || "",
      effort: choice.effort || "",
      state: "idle",
      unread_count: 0,
      unread_reason: null,
      working: false,
      has_terminal: false,
    };
    const provisionalMessage = provisionalMessageEntry(provisionalMessageKey, submission.message, submission.operationId);
    selectKind("agent");
    openConversation(provisionalAgentId);
    adoptPanelBody(controller);
    let messageDelivered = false;
    let creationError = null;

    const creationCall = retry ? chatRepository.currentCall() : submission.call;
    controller.markOperationKind(submission, "creation");
    const performCreation = async (handle) => {
      const entityId = await ensureEntity(creationCall);
      const added = await creationCall("agent.add", {
        entity_id: entityId,
        creation_id: submission.creationId,
        ...projectWorkerCreationParams(choice.projectWorkerCreation),
        ...newAgentParams(choice),
      });
      const createdAgent = (added && added.agent) || null;
      if (!createdAgent || !createdAgent.id) throw new Error("agent.add did not return the created agent");
      const resolvedIdentity = {
        entityId,
        agentId: createdAgent.id,
        conversationId: conversationIdOf(createdAgent),
        threadId: createdAgent.thread_id,
        threadGenerationRevision: createdAgent.thread_generation_revision,
      };
      chatOwnership.resolve(controller, resolvedIdentity);
      controller.absorbAgent(createdAgent);
      void refreshCompleteRoster();
      controller.clearOperationKind(submission);
      handle.moveScope(pendingThreadScope(provisionalAgentId), pendingThreadScope(createdAgent.id, createdAgent.thread_id));
      renameAgentIdentity(provisionalAgentId, createdAgent.id, controller);
      handle.rekey(provisionalAgentId, createdAgent.id, { ...provisionalAgent, ...createdAgent, id: createdAgent.id });
      const addressedSubmission = controller.addressSubmission(submission, creationCall);
      await postSubmission(controller, addressedSubmission, (posted) =>
        rekeyPostedMessage(handle, provisionalMessageKey, provisionalMessage, posted));
      messageDelivered = true;
      await wakeAgent(addressedSubmission);
    };

    // The agent that failed to exist leaves the id under the selection, and
    // takes the panel back only where the panel still shows it. A reader who
    // selected something else meanwhile keeps it. Says whether it was shown.
    const leaveProvisional = () => {
      const shown = selectedKind === "agent" && selectedId === provisionalAgentId;
      if (selectedId === provisionalAgentId) chooseAgent(selectedBeforeCreate);
      return shown;
    };
    const onRevert = (error) => {
      creationError = error;
      // Retry is offered from here, and must not join the attempt that failed.
      if (!controller.isBound()) creating = null;
      if (operationIsUncertain(error)) {
        controller.recordOperationFailure(submission, error);
        if (leaveProvisional()) { selectKind("add"); paint(); }
        return;
      }
      if (leaveProvisional()) {
        selectKind(kindBeforeCreate);
        openConversation(selectedBeforeCreate);
      }
      if (messageDelivered) return;
      restoreSubmissionDraft(controller, submission, error);
    };

    const settling = runOptimistic({
      scope: pendingAgentsScope(),
      records: [
        insertRecord(provisionalAgentId, provisionalAgent),
        insertRecord(provisionalMessageKey, provisionalMessage, {
          scope: pendingThreadScope(provisionalAgentId),
          clearedBy: creationMessageHasArrived,
        }),
      ],
      call: performCreation,
      operation: () => controller.writeOperation(submission),
      failureSummary: "Could not start the agent",
      onRevert,
    }).then(() => creationError).finally(() => {
      if (creating?.promise !== settling) return;
      creating = null;
      if (controller.isBound()) chatOwnership.releaseProvisional();
    });
    creating = { controller, promise: settling };
    // Draft restoration makes Send available as soon as the attempt settles.
    // A background refresh must never keep the failed attempt in charge.
    void settling.then(refreshAfterSend).catch((error) => {
      if (standing()) notifyError("Could not start the agent", error.message);
    });
    return settling;
  };

  /** Send a message to an agent that exists.
   *
   *  The message goes into the conversation's own record before the post
   *  leaves, and the record is what every reader of that conversation paints
   *  from — so the announcement that write makes is what puts it on screen,
   *  here and in every other tab and surface on it alike. One cache round trip,
   *  not the frame send was pressed in: there is one conversation, and this is
   *  where it is kept rather than in a second store beside the panel. What the
   *  post answers stamps the sequence onto it; a refusal takes it back out. */
  const deliverSubmission = (controller, submission) => {
    const address = conversationRecordAddress(cacheScope, submission.address);
    const agent = agentOf(submission.address.agentId);
    const wakesAgent = (entity.kind === "branch" || entity.kind === "workspace") && !agentIsUp(agent);

    let messageDelivered = false;
    let preparedSubmission = submission;
    let cached = false;
    const onSaved = (ready) => {
      cached = true;
      preparedSubmission = controller.finishStagingDraft(ready);
      const { conversationId, threadId, threadGenerationRevision } = ready.address;
      if (threadId !== submission.address.threadId) {
        chatRepository.observeThreadGeneration(conversationId, threadId, threadGenerationRevision);
      }
      return preparedSubmission;
    };
    const staged = address && !submission.durable ? stageSubmission(address, submission, onSaved) : null;
    const preparedAddress = () => conversationRecordAddress(cacheScope, preparedSubmission.address);

    const call = async () => {
      const sent = await postSubmission(controller, submission, (posted) => {
        const current = preparedAddress();
        return current && settleProvisional(current, preparedSubmission, posted);
      }, {
        persisted: staged?.persisted,
        claim: async () => {
          const prepared = staged ? await staged.claim() : submission;
          if (prepared) preparedSubmission = prepared;
          return prepared;
        },
      });
      messageDelivered = true;
      if (sent && wakesAgent) {
        await wakeAgent(preparedSubmission);
      }
    };

    const settling = runOptimistic({
      scope: pendingAgentsScope(),
      records: wakesAgent && agent ? [startingRecord(agent.id)] : [],
      call,
      operation: () => controller.writeOperation(submission),
      failureSummary: "Message failed",
      onRevert: (error) => {
        if (messageDelivered || !chatRepository.active) return;
        if (submission.waitsForStaging && !cached) {
          controller.forgetLocalPost(submission);
          return;
        }
        if (preparedSubmission.address.threadId !== submission.address.threadId) {
          const current = preparedAddress();
          if (current) void settleProvisional(current, preparedSubmission, { localStatus: "failed", retryable: true });
          return;
        }
        if (address) void withdrawProvisionalMessage(address, submission.operationId);
        restoreSubmissionDraft(controller, preparedSubmission, error);
      },
    });
    paintChat();
    const finished = settling.then((completed) => {
      void refreshAfterSend();
      // Waking the agent can fail after the post has already settled.
      return messageDelivered || completed;
    });
    return submission.waitsForStaging && staged
      ? staged.persisted.then(() => true, () => false) : finished;
  };

  const postProvisional = (controller, submission, { retry = false } = {}) => {
    const deliver = () => {
      const call = retry ? chatRepository.currentCall() : submission.call;
      const addressed = controller.addressSubmission(submission, call);
      controller.clearOperationKind(submission);
      return deliverSubmission(controller, addressed);
    };
    if (controller.isBound()) return deliver();
    if (!creating) return createAgentWithMessage(controller, submission, { retry });
    if (creating.controller !== controller) throw new Error("Another agent creation is already in flight");
    return creating.promise.then((error) => {
      if (!chatRepository.active) return;
      if (!controller.isBound()) throw error || new Error("Agent creation did not finish");
      return deliver();
    }).catch((error) => {
      if (!chatRepository.active) return;
      restoreSubmissionDraft(controller, submission, error);
      if (standing()) notifyError("Message failed", error.message);
    });
  };

  /** Where the user was standing when they wrote this: the workspace this rail
   *  reached the project's conversation from, ahead of whatever they attached
   *  (core/chatRepository.js merges the two). Every other rail sends the
   *  message as it is — a workspace's own agents are already in it, and the
   *  project's own page stands in none. */
  const stamped = (message) => {
    const stamp = whereStamp();
    return stamp ? { ...message, viewing_context: { version: 1, items: [stamp] } } : message;
  };

  /** Asked as each message leaves, never when it was typed: the page can turn
   *  to another project under a conversation the host keeps open. */
  const sharing = () => ({ shareContext: contextShare?.().shared ?? true });

  /** A typed message. `interrupt` rides on the post rather than travelling as a
   *  verb of its own: Build never stops a turn without one to put in its place,
   *  and a second round trip is a window in which the agent starts a fresh turn
   *  or finishes. One send path, one flag. */
  const sendFrom = (controller, body, attachments, { interrupt = false, standalone = false } = {}) => {
    if (resettingConversation) return undefined;
    // Read before the submission is captured, which empties the composer.
    const sent = captureOutgoingMessage(host.querySelector("#rail-composer .composer"));
    const message = stamped({ body, attachments, ...(interrupt ? { interrupt: true } : {}) });
    if (!controller.identity.agentId) {
      const refusal = newAgentRefusal();
      if (refusal) throw new Error(refusal);
      assertNewAgentName();
      const submission = controller.captureProvisionalSubmission(
        message,
        { ...newAgentChoice(), ...newAgentWork(), projectWorkerCreation: entity.kind === "project" && !!entity.pinnedAgentId },
        { ...sharing(), standalone },
      );
      outgoingSends.hold(submission.operationId, controller, sent);
      pendingWork = { role: "", level: STARTING_LEVEL };
      void postProvisional(controller, submission);
      return undefined;
    }
    const agentRunning = agentSessionIsLive(agentInFocus());
    const stageDraft = bindConversationCache().generationMismatch();
    const submission = controller.captureSubmission(message, { ...sharing(), standalone, agentRunning, stageDraft });
    outgoingSends.hold(submission.operationId, controller, sent);
    const delivered = deliverSubmission(controller, submission);
    if (submission.waitsForStaging) return delivered;
    void delivered.catch((error) => {
      if (standing()) notifyError("Message failed", error.message);
    });
    return undefined;
  };

  /** A press on the actions the agent suggested. It goes out as the message it
   *  is — same adoption, same waking, same refresh — and the daemon composes
   *  what the agent hears out of the options it offered. */
  const choose = ({ messageId, optionIds }) => {
    const controller = controllerInFocus();
    const message = stamped({ option_reply: { message_id: messageId, option_ids: optionIds } });
    return deliverSubmission(controller, controller.captureSubmission(message, sharing()));
  };

  // ---- the strip's presses --------------------------------------------------

  /** A press that moves the rail between its two conversations, or null when it
   *  is not one: the project's bubble from the work item, and any bubble below
   *  the line from the project's — which is the way back. */
  const swapForPress = (type, agentId) => {
    if (!swap) return null;
    if (type === "project" && !onProjectAgentRail) {
      return () => openAlongsideSelection(projectPin(alongsideEntity.agents, alongsideEntity.pinnedAgentId)?.id);
    }
    if (onProjectAgentRail && (type === "agent" || type === "ghost")) {
      return () => openAlongsideSelection(agentId || null);
    }
    // The `+` below the line opens the chooser on the workspace's side.
    if (onProjectAgentRail && type === "add") return () => openAlongsideSelection(null, { adding: true });
    return null;
  };

  /// The owner `project.ensure_conversation` answers with. The press names no
  /// harness, model or effort: what a project agent starts on is the DEVICE's
  /// setting, and the bridge mints the owner on it.
  const mintProjectConversation = async () => {
    const call = chatRepository.currentCall();
    const answer = await call("project.ensure_conversation", {
      project_id: projectAgent.projectId,
    });
    return answer?.entity_id || answer?.run_id;
  };

  /**
   * Put the project's conversation in this panel, with the page staying on the
   * work item it is standing on.
   *
   * The owner is minted HERE, by the press — a rail that minted one to paint a
   * bubble would give every workspace page a project agent, a scratch directory
   * and a run that nobody asked for.
   */
  const openProjectAgent = async (agentId) => {
    if (projectOwner) {
      swap.toProject(projectOwner, agentId);
      return;
    }
    if (mintingProjectAgent) return;
    mintingProjectAgent = true;
    try {
      const entityId = await mintProjectConversation();
      if (standing() && entityId) swap.toProject(entityId, agentId);
    } catch (error) {
      mintingProjectAgent = false;
      if (standing()) notifyError("No conversation for this project", error.message || String(error));
    }
  };

  /** What pressing a bubble selects. The ghost, and the project's own bubble
   *  on the project's rail, stand for the conversation the rail is on. */
  const pressedSelection = (type, agentId) => ({
    kind: type === "add" ? "add" : "agent",
    agentId: type === "agent" ? agentId : selectedId,
  });

  const isSelected = ({ kind, agentId }) =>
    kind === selectedKind && (kind !== "agent" || agentId === selectedId);

  const replaceLinkedRailSelection = place => {
    if (!standing() || !grantsRouteIsCurrent()) return;
    const route = placeRoute();
    if (!hasChatPlace(route) && !isProjectSettings(route)) return;
    grantsAgentId = null;
    wantedAgentId = null;
    chatSecretGrants.close();
    context.agentView = place.agentView;
    replacePlace(place);
  };

  function chatPlaceForSelection(kind, agentId) {
    if (kind === "add") return { newAgent: true };
    return { agent: agentId || undefined };
  }

  function recordRailSelection(kind, agentId) {
    replaceLinkedRailSelection(chatPlaceForSelection(kind, agentId));
  }

  function openAlongsideSelection(agentId, { adding = false } = {}) {
    recordRailSelection(adding ? "add" : "agent", agentId);
    if (onProjectAgentRail) swap.toWorkItem(agentId, { adding });
    else void openProjectAgent(agentId);
  }

  /** Every bubble toggles the same way (#148): pressing the selected one puts
   *  the panel away, or brings it back on the same selection, whichever way it
   *  is on the screen; pressing another selects it and shows the panel. */
  const pressBubble = (type, agentId) => {
    const swapping = swapForPress(type, agentId);
    const pressed = pressedSelection(type, agentId);
    if (swapping) {
      swapping();
      return;
    }
    if (!isSelected(pressed)) select(pressed);
    else if (panelOut()) closePanel({ restoreFocus: true, recordDismissal: true });
    else reopenPanel();
  };

  const reopenPanel = () => {
    if (placeRoute().agentView === "closed" && placeRoute().agent === selectedId && grantsRouteIsCurrent()) setPlaceView(selectedId);
    if (selectedKind === "agent" && lazyViewReadsEnabled(context.deviceId)) conversationOpening += 1;
    showPanel();
  };

  /** Put the panel on screen without touching the pin: docked it is already
   *  there, and unpinned this is the popover opening on the bubble that was
   *  pressed. */
  const showPanel = () => {
    if (panelVisible) return;
    const opening = !host.querySelector("#rail-panel");
    panelVisible = true;
    paint();
    const standing = host.querySelector("#rail-panel");
    panelMotion.setVisible({ panel: standing, visible: true, opening, apply: syncPopover });
  };

  /** Open this agent's conversation in the panel, with the panel out. */
  const openAgent = (agentId) => {
    selectKind("agent"); // opening a real conversation ends the chooser
    selectionFromMemory = false;
    openConversation(agentId);
    showPanel();
  };

  /** Another agent on this branch, beside the ones already here. It starts on
   *  the harness this browser prefers (an empty preference sends nothing and
   *  the daemon's own default stands) and nothing runs until it is spoken to.
   *
   *  The preference is a record and the offer is where it clamps: a browser
   *  that stored the carrier no surface offers any more creates the agent every
   *  other surface would have created. */
  const openNewAgent = () => {
    if (!entity.entityId || !pageTakesNewAgent()) return;
    selectKind("add");
    recordRailSelection("add");
    // The browser's stored harness preference seeds the chooser's highlight,
    // clamped to the offer — the record the silent + used to spend outright.
    // The human now sees the choice before anything is created; the send is
    // what creates, exactly as it does on a branch with no agents at all.
    seedNewAgentDefaults();
    showPanel();
    disposeTui();
    paint();
  };

  const selectors = {
    agent: ({ agentId }) => {
      openAgent(agentId);
      // The other conversation is on disk already: the paint opens its record
      // and draws it, with no round trip between the press and the words.
      paint();
    },
    add: openNewAgent,
  };
  const select = (pressed) => selectors[pressed.kind](pressed);

  /**
   * Take the open agent back off the branch.
   *
   * Destructive twice over — the agent's session is killed and its conversation
   * goes with it — so it asks first, with the outline of what will happen.
   *
   * A daemon that refuses (an older binary with no `agent.remove` at all, or an
   * agent whose session is mid-spawn) leaves the rail exactly as it was: the
   * refusal is said the standard way and the same button is still there to try
   * again with.
   */
  const removeAgent = async (anchor) => {
    const agent = settledAgentInFocus();
    if (!agent || !entity.entityId) return;
    const entityId = entity.entityId;
    const call = chatRepository.currentCall();
    if (!(await confirmActionAt(anchor, removeAgentConfirm(agent, entity.kind)))) return;
    if (!standing() || entity.entityId !== entityId || settledAgentInFocus()?.id !== agent.id) return;
    if (isPending(pendingAgentsScope(), agent.id)) return;
    const records = [removeRecord(agent.id)];
    const remaining = projectPending(visibleAgents(), records, { keyOf: agentIdOf });
    openConversation(selectAgentId(remaining, null));
    await runOptimistic({
      scope: pendingAgentsScope(),
      records,
      call: async () => {
        const answer = await call("agent.remove", { entity_id: entityId, agent_id: agent.id });
        forgetCreatedAgent({ deviceId: context.deviceId, entityId }, agent.id);
        return answer;
      },
      failureSummary: "Could not remove the agent",
      onRevert: () => {
        openConversation(agent.id);
        paint();
      },
    });
    await refreshCompleteRoster();
    await refreshFeed();
    await refresh();
  };

  // ---- TUI ------------------------------------------------------------------

  /// The same panel, attached to the agent's own screen.
  ///
  /// The PTY is sized to the panel, not to a full-width tab: the pane's own
  /// observer measures the box it is mounted in and resizes the terminal (and
  /// the PTY behind it) to match, so a TUI drawn for 120 columns redraws for
  /// the rail's width. The touch key bar comes with the pane.
  const mountTui = () => {
    const body = host.querySelector("#rail-body");
    if (!body) return;
    body.classList.add("rail-body-tui");
    const agent = agentOf(selectedId);
    const controller = controllerForAgent(agent);
    const target = entity.entityId && !entity.adoptable
      ? { id: controller?.identity.entityId || entity.entityId, ...(controller ? { agent_id: controller.identity.agentId } : {}) }
      : { project_id: entity.projectId, ...(entity.worktreeId ? { worktree_id: entity.worktreeId } : {}) };
    tui = mountAgentTab(body, target, {
      deviceId: context.deviceId,
      idleLabel: "No agent session is running here",
      onStart: startAgent,
    });
  };

  /** Put the open agent back on its screen. It names no harness: the agent is
   *  locked to the one it was created on, and its conversation is waiting
   *  there.
   *
   *  The daemon answers the start before the harness exists, so the row wears
   *  AGENT_STARTING from the press: the answer to a start is the entity's own
   *  next word about the session, never this reply. A start that outlives the
   *  timer settles the same way — the patch stands, and nothing is thrown at
   *  the pane that would paint a refusal over a session coming up. */
  const startAgent = async () => {
    const agent = agentOf(selectedId);
    const threadId = controllerForAgent(agent)?.identity.threadId;
    const call = chatRepository.currentCall();
    let started = null;
    let refusal = null;
    const settled = await runOptimistic({
      scope: pendingAgentsScope(),
      records: agent ? [startingRecord(agent.id)] : [],
      call: async () => {
        const entityId = await ensureEntity(call);
        started = await replyOrNothing(
          call("agent.start", {
            id: entityId,
            ...(agent ? { agent_id: agent.id } : {}),
            ...threadGenerationParam(threadId),
          }),
        );
      },
      notify: false,
      onRevert: (error) => {
        refusal = error;
      },
    });
    if (started && started.agent_id) chooseAgent(started.agent_id, { recordRoute: true });
    await refresh();
    if (!settled) throw refusal;
    return started;
  };

  const disposeTui = () => {
    if (!tui) return;
    tui.dispose();
    tui = null;
  };

  // ---- lifecycle ------------------------------------------------------------

  /** Take up which workspaces are blocked, and redraw what offers an agent
   *  where that moved: no row moves with a workspace's status.
   *  The snapshot replayed at subscribe is drawn by the first paint below. */
  let firstPaintDone = false;
  const learnBlockedWorkspaces = () => {
    const next = new Set((feedView?.workspaces || []).filter(workspaceRecoveryBlocked)
      .map((workspace) => workspace.workspace_id || workspace.id));
    if (next.size === blockedWorkspaces.size && [...next].every((id) => blockedWorkspaces.has(id))) return;
    blockedWorkspaces = next;
    if (!firstPaintDone) return;
    paint();
  };
  const stopFollowingPins = followInboxPin(context.deviceId, paintInboxPin);
  const stopFollowingLevels = onLevelPicked((place) => {
    if (place.deviceId !== context.deviceId || place.agentId !== selectedId || !firstPaintDone) return;
    repaintStrip();
    paintLevelBell();
  });
  const stopFollowingAlerts = onAlertsChanged((changed) => {
    if (changed !== context.deviceId || !firstPaintDone) return;
    alertPaints += 1;
    repaintStrip();
    paintChat(); // a message says how the alert it raised ended
    paintLevelBell(); // a device that has just said it keeps levels
  });
  const unsubscribeFeed = subscribeFeed((feed) => {
    // One machine's rows, not the merge: this work item is on the machine its
    // link named, and every machine mints a `proj-1` — so the row is looked for
    // by the machine and the project together.
    const shownBadge = projectBadgeSignature(standingProjectBadge());
    feedView = deviceFeedView(feed, context.deviceId);
    feedRow = toolbarIdentity(feedRoute(), feedView).row;
    learnBlockedWorkspaces();
    paintRailStatus();
    // A tracking notice names the agent that acted, and that name comes off
    // the feed — so a feed that moved can change a line already on screen.
    // The fingerprint decides whether it actually repaints.
    paintChat();
    // The head wears the badge too, and nothing else here draws it.
    if (firstPaintDone && projectBadgeSignature(standingProjectBadge()) !== shownBadge) paint();
  });
  // A reference in a message resolves against the app-wide index, which can
  // learn a name after the line is painted — another project's workspace, a
  // task list read later. The index version is in the chat fingerprint, so
  // only a change that could move an answer repaints.
  const unsubscribeReferenceIndex = subscribeReferenceIndex(() => paintChat());
  const stopFollowingDevices = onDevicesChanged(syncDeviceLabel);

  // The feed names this work item — agents included — and its snapshot replays
  // synchronously at subscribe, so the strip and the panel stand up on it in
  // the same frame the rail is mounted in. The row record, read a turn later,
  // is the same shape from a page the pushes keep more current; it reconciles.
  const feedSeedEntity = feedRow ? railEntity(feedRow, context.kind) : null;
  if (feedSeedEntity && feedSeedEntity.agents.length && !visibleAgents().length) {
    reconcileOptimistic(pendingAgentsScope(), feedSeedEntity.agents, { keyOf: agentIdOf });
    entity = feedSeedEntity;
    // The same selection a read makes, so the seed and the record agree on
    // whose conversation the panel is showing. Only a row that names its agents
    // seeds: an agentless row has no selection to make, and making one anyway
    // would wipe the remembered choice the record is about to honor.
    settleSelection();
  }
  firstPaintDone = true;
  paint();
  void refresh().catch(() => {});
  const stopFollowingProjects = followProjectList();
  // The harnesses and their models, asked of the machine this rail is mounted
  // on and held there (core/modelCatalog.js). The new-agent view leads with
  // that bridge's default, which is this answer's to give, so a paint that
  // lands before it holds the client's own first harness and moves when the
  // answer does.
  // A machine that has not answered yet offers what it last offered, off disk,
  // and its own answer replaces that when it lands: the rail follows it, and
  // one heard before the first read settled is the one that stands.
  let catalogSettled = false;
  let catalogHeard = null;
  const takeCatalog = (offered) => {
    catalog = offered;
    seedNewAgentDefaults();
    paint();
  };
  const stopFollowingCatalog = followDeviceCatalog(context.deviceId, (held) => {
    if (!standing() || !held) return;
    if (catalogSettled) takeCatalog(held);
    else catalogHeard = held;
  });
  Promise.all([deviceCatalog(context.deviceId), readProjectAgentSetting()]).then(([offered, setting]) => {
    if (!standing()) return;
    projectAgentSetting = setting;
    catalogSettled = true;
    takeCatalog(catalogHeard || offered);
  });
  // Clocks advance cached labels independently of the timeline's paint fingerprint.
  threadTimeWatcher = watchTimeUpdates(() => refreshThreadTimes(host));
  syncThreadTimeVisibility();
  // The faster clock is the "working for 4m" status line.
  statusTicker = setInterval(paintRailStatus, 1000);
  // Device-wide facts stay cached; the visible strip follows the conversation
  // in focus, including swaps between workspace workers and project agents.
  usageLimitBanner = mountUsageLimitBanner(
    () => host.querySelector("#rail-panel"),
    context.deviceId,
    () => agentInFocus()?.provider || "",
  );
  const visibilityChanged = () => {
    if (document.hidden) leaveUnreadMarker();
    else paintChat();
  };
  document.addEventListener("visibilitychange", visibilityChanged);
  const stopWaitingForReader = onReaderReturns(paintChat);
  document.addEventListener("keydown", dismissOnEscape);
  document.addEventListener("pointerdown", dismissOnOutsidePointer);
  window.addEventListener("hashchange", dismissOnNavigation);
  const cancelPanelMotion = () => panelMotion.cancel();
  panelMotion = createChatPanelMotion(host, { onPhase: syncPopover });
  window.addEventListener("resize", cancelPanelMotion);

  /// Everything the rail hears — the cache, the feed, the machine's catalog,
  /// the composer's controller, the clock and the reader coming back — stopped
  /// once: when the rail is disposed, or before that, the moment the machine it
  /// stands over is retired and its repository with it. A feed or a cache
  /// write delivered during the retirement then finds nobody to paint through
  /// the retired scope, and the rail keeps its last paint until the shell
  /// stands the route's rail up again (core/shell.js).
  let listening = true;
  const stopListening = () => {
    if (!listening) return;
    listening = false;
    awaitedAgent.stop();
    bubbleTooltip.dispose();
    unregisterSyncThread();
    unreadPill?.dispose();
    cancelHistory?.();
    chatLanding.dispose();
    messageArrival.clear();
    activityRuns?.dispose();
    activityRuns = null;
    for (const record of detailRecords.values()) record.dispose();
    stopFollowingProjects?.();
    pinnedRecord.dispose({ flushPending: false });
    document.removeEventListener("visibilitychange", visibilityChanged);
    stopWaitingForReader();
    unwatchCache();
    clearInterval(statusTicker);
    statusTicker = null;
    threadTimeWatcher.dispose();
    stopFollowingCatalog();
    unsubscribePending();
    unsubscribeFeed();
    stopFollowingAlerts();
    stopAnswerJumps();
    stopFollowingPins();
    stopFollowingLevels();
    unsubscribeReferenceIndex();
    stopFollowingDevices();
    secretEnvironmentContext.dispose();
    chatSecretGrants.close();
    unsubscribeComposerController?.();
    unsubscribeComposerController = null;
  };
  const stopHearingRetirement = chatRepository.onRetired(stopListening);

  // A host change may alter the strip and workspace stamp while the exact
  // canonical project conversation, composer and thread remain mounted.
  const selectedIsProjectPin = () => entity.pinnedAgentId
    ? selectedId === entity.pinnedAgentId : agentOf(selectedId)?.project_role === "coordinator";

  const canRetarget = (next) => standing() && context.kind === "project" && selectedKind === "agent"
    && selectedIsProjectPin() && next.openAgentId === selectedId
    && next.deviceId === context.deviceId && next.projectId === projectId
    && next.chatRepository === chatRepository && ["project", "workspace"].includes(next.kind);

  const retarget = (next, nextSwap) => {
    swap = nextSwap;
    Object.assign(context, { projectAgent: null, alongside: null, fromWorkspace: null }, next);
    grantsAgentId = linkedGrantsAgent(next);
    ({ projectAgent, standing: onProjectAgentRail } = projectAgentState(context));
    fromWorkspace = context.fromWorkspace;
    restamp();
    namePageWorkspace();
    panelVisible = hosted || next.agentView !== "closed";
    unwatchAlongsideRow?.();
    unwatchAlongsideRow = null;
    watchedAlongsideId = undefined;
    alongside = context.alongside ? createAgentRailContext(context.alongside) : null;
    alongsideEntity = railEntity(null, alongsideKind(context));
    paint();
    void refresh();
  };

  function applyLinkedChatView(next, selected) {
    const hadGrants = grantsAgentId;
    context.agentView = next.agentView;
    grantsAgentId = linkedGrantsAgent(next);
    if (next.agentView === "closed") {
      closePanel();
      return;
    }
    if (selected) showPanel();
    if (hadGrants || grantsAgentId) paint();
    else if (panelOut() && host.querySelector("#rail-panel")) syncChatSecretGrants();
  }

  return {
    canRetarget,
    retarget,
    setAgentView(next = {}) {
      const selection = linkedChatSelection(next);
      if (!standing() || (selection && !isSelected(selection))) return false;
      applyLinkedChatView(next, Boolean(selection));
      return true;
    },
    /** Put the panel away without touching the docked/card preference — what a
     *  toolbar tab press means on a phone, where the chat covers the page it
     *  is about to change (#62). Unlike `dismissPopover` this does not spare a
     *  PINNED panel: the pin is remembered across widths, so a reader who
     *  docked the chat on a desktop would otherwise never get it out of the
     *  way on a phone. The preference itself is left exactly as it was. */
    collapse() {
      closePanel();
    },
    /** The host showed or hid the conversation, or the page behind it moved:
     *  the reader comes and goes with it, and a conversation coming back into
     *  view is painted with whatever arrived while it was out of it. */
    hostChanged() {
      if (!standing()) return;
      syncHostedHead();
      syncContextShare();
      const mark = hostMark();
      if (mark === hostWas) return;
      hostWas = mark;
      // Out of view is the end of a visit for what failed to load in it: the
      // return asks once more. The reader's place in the conversation stays.
      if (!hostShown()) previewVisit += 1;
      paint();
    },
    dispose() {
      disposed = true;
      bubbleTooltip.dispose();
      stopHearingRetirement();
      stopListening();
      for (const marker of unreadMarkers.values()) marker.leave();
      panelMotion.cancel();
      usageLimitBanner.dispose();
      disposeTitleMotion();
      disposeTui();
      disposeSurfaces();
      lineage.dispose();
      completionToast.dispose();
      completionTracker.reset();
      disposeComposerClearance?.();
      disposeComposerClearance = null;
      alertPanel.dispose();
      closeHeadMenus();
      composerControl?.dispose?.();
      replyComposer?.dispose();
      disposeComposerModelMenu();
      releaseFaces();
      document.removeEventListener("keydown", dismissOnEscape);
      document.removeEventListener("pointerdown", dismissOnOutsidePointer);
      window.removeEventListener("hashchange", dismissOnNavigation);
      window.removeEventListener("resize", cancelPanelMotion);
      unwatchResetSupport();
      unwatchMethods();
      chatOwnership.dispose();
      if (ownsChatRepository) chatRepository.dispose();
      host.classList.remove(POPOVER_CLASS, COLLAPSED_CLASS, "rail-unpinned");
      host.innerHTML = "";
    },
  };
}
