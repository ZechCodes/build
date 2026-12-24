// The shade over the side that does not match (#470): while the open chat is
// not of the open page, the side the reader is not on is greyed, and says how
// to bring the two back in line.
//
// The model (core/mismatchShadeModel.js) decides from the cached feed, the
// chat's cached task list and the side the reader is on (core/focusedSide.js).
// This module lays the answer over `#view` or `#conversation-host`: everything
// else in that side is made inert, never unmounted, so its drafts, scroll,
// terminals and running work are there when the shade lifts.
//
// A move changes the page, the chat and the side in one turn of the event
// loop. The answer is worked out once, after it, so nothing in between shows.

import { App, go } from "../app.js";
import { $ } from "../dom.js";
import {
  focusConversation, openConversation, openConversationPage, selectedConversationKey, selectedTask, subscribeConversation,
} from "./conversationHost.js";
import { createAnchoredMenu } from "./anchoredMenu.js";
import { patchInnerHtml } from "./domPatch.js";
import { CHAT_SIDE, PAGE_SIDE, focusedSide, setFocusedSide, subscribeFocusedSide, watchFocusedSide } from "./focusedSide.js";
import { everyAgentRow } from "./inboxConversations.js";
import { layoutFloats, layoutState, paneShown, subscribeLayout } from "./layoutController.js";
import { pageBesidePanel, paneVisibility } from "./layoutModel.js";
import { subscribeCache } from "./localCache.js";
import { AGENT_CHOICE, PICK_CHOICE, TASKS_CHOICE, agentChat, belongs, placeOf, routeChat, shadeModel, taskChat } from "./mismatchShadeModel.js";
import { TASKS_BUTTON, shadeHtml } from "./mismatchShadeRender.js";
import { hide, reveal, settleHidden } from "./motion.js";
import { chosenChat, keepPanelOverPage, subscribeChat } from "./shell.js";
import { subscribeFeed } from "./taskFeed.js";
import { openAgentsMenu } from "./toolbar.js";
import { readTasksRecord, tasksAddress } from "./trackerCache.js";
import "../styles/mismatchShade.css";

const HOSTS = { [PAGE_SIDE]: "#view", [CHAT_SIDE]: "#conversation-host" };
const LABELS = { [PAGE_SIDE]: "Page greyed out", [CHAT_SIDE]: "Chat greyed out" };

function focusPage() {
  const root = $("#root");
  if (!root) return;
  root.setAttribute("tabindex", "-1");
  root.focus({ preventScroll: true });
}

const FOCUS_SIDE = { [PAGE_SIDE]: focusPage, [CHAT_SIDE]: focusConversation };
const otherSide = (side) => (side === PAGE_SIDE ? CHAT_SIDE : PAGE_SIDE);

const OPEN_LIST = '[aria-expanded="true"]';

/** One side's shade: a sibling laid over everything else in its host.
 *  `onRedraw()` hears its buttons change or go. */
function createShade(side, { onPress, onKey, onRedraw }) {
  const host = $(HOSTS[side]);
  const element = document.createElement("div");
  element.className = "mismatch-shade";
  element.dataset.mismatchShade = side;
  // A press here is not a press on the page, which would put a floating panel away.
  element.toggleAttribute("data-keeps-panel", true);
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", LABELS[side]);
  // A press on the bare shade focuses it, not the greyed side it stands in,
  // which would count as turning there before the press is over.
  element.tabIndex = -1;
  element.hidden = true;
  // A press that shuts a list opened from here is spent on that. Heard on the
  // window, before the list's own watch on the document shuts it.
  let shutsList = false;
  const onPointerDown = () => { shutsList = Boolean(element.querySelector(OPEN_LIST)); };
  window.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("click", (event) => {
    const spent = shutsList;
    shutsList = false;
    onPress(event, { spent });
  });
  element.addEventListener("keydown", onKey);
  host?.append(element);
  let html = "";
  let covering = false;

  const under = () => [...(host?.children || [])].filter((child) => child !== element);
  const setUnderInert = (inert) => {
    for (const child of under()) child.toggleAttribute("inert", inert);
  };

  function paint(model) {
    const next = shadeHtml(model);
    if (next === html) return;
    html = next;
    onRedraw();
    patchInnerHtml(element, next);
  }

  function cover(model) {
    paint(model);
    if (covering) return;
    covering = true;
    const held = under().some((child) => child.contains(document.activeElement));
    if (held) document.activeElement.blur();
    setUnderInert(true);
    element.inert = false;
    void reveal(element, { axis: "opacity" });
    if (held) FOCUS_SIDE[otherSide(side)]();
  }

  function lift() {
    if (!covering) return;
    covering = false;
    onRedraw();
    const held = element.contains(document.activeElement);
    if (held) document.activeElement.blur();
    setUnderInert(false);
    element.inert = true;
    void hide(element, { axis: "opacity" });
    if (held) FOCUS_SIDE[side]();
  }

  return {
    cover, lift,
    dispose() {
      if (covering) setUnderInert(false);
      window.removeEventListener("pointerdown", onPointerDown, true);
      settleHidden(element);
      element.remove();
    },
  };
}

/** The cached task list of one project at a time: undefined until it is read. */
function followTasks(onChange) {
  let at = null;
  let record;
  let reads = 0;
  let stop = () => {};
  const read = async ({ deviceId, projectId }) => {
    const mine = ++reads;
    const latest = await readTasksRecord(deviceId, projectId);
    if (mine !== reads) return;
    record = latest;
    onChange();
  };
  function dispose() {
    reads += 1;
    stop();
    stop = () => {};
    at = null;
    record = undefined;
  }
  return {
    of(project) {
      const key = `${project.deviceId}/${project.projectId}`;
      if (key === at) return record;
      dispose();
      at = key;
      stop = subscribeCache(tasksAddress(project.deviceId, project.projectId), () => void read(project));
      void read(project);
      return record;
    },
    dispose,
  };
}

/** Both sides are in front of the reader, with a chat open beside a page. A
 *  phone, and a floating panel with no room beside it, show one at a time. */
const sidesShown = () => !App.gated && !document.body.classList.contains("gated")
  && paneShown("detail") && pageBesidePanel(layoutState());

/** Stand both shades. Returns the way out. */
export function mountMismatchShade() {
  let feed = {};
  let model = null;
  let queued = false;
  let disposed = false;
  const tasks = followTasks(schedule);
  const tasksMenu = createAnchoredMenu(document, {
    title: "Tasks",
    className: "shade-tasks",
    ownerSelector: TASKS_BUTTON,
    align: "start",
    itemsFor: () => listedTasks().map(({ id, name, status }) => ({ id, label: name, description: status })),
    onChoose: (id) => {
      const chosen = listedTasks().find((task) => task.id === id);
      if (chosen) void openPage(chosen);
    },
  });
  const heard = { onPress, onKey: tasksMenu.onKey, onRedraw: tasksMenu.close };
  const shades = Object.fromEntries([PAGE_SIDE, CHAT_SIDE].map((side) => [side, createShade(side, heard)]));

  function listedTasks() {
    return model?.choices.find((choice) => choice.act === TASKS_CHOICE)?.tasks || [];
  }

  function openAgentChat(rows) {
    const chosen = chosenChat();
    if (!chosen) return null;
    const key = selectedConversationKey();
    const row = rows.find((candidate) => candidate.key === key);
    return { project: chosen.route, chat: row ? agentChat(row, { local: chosen.preservePageRoute }) : routeChat(chosen.route) };
  }

  /** What stands now: null for nothing greyed, undefined while the chat's
   *  tasks are still being read, which leaves the sides as they are. */
  function standing() {
    const place = sidesShown() && placeOf(App.route, feed);
    if (!place) return null;
    const rows = everyAgentRow(feed);
    const task = selectedTask();
    const open = task ? { project: task } : openAgentChat(rows);
    if (!open) return null;
    const record = tasks.of(open.project);
    const chat = open.chat || taskChat(task, record, rows);
    if (record === undefined && (task || !belongs(chat, place))) return undefined;
    return shadeModel({ place, chat, side: focusedSide(), feed, rows, record });
  }

  function evaluate() {
    queued = false;
    if (disposed) return;
    const next = standing();
    if (next === undefined) return;
    model = next;
    for (const side of [PAGE_SIDE, CHAT_SIDE]) if (model?.covers !== side) shades[side].lift();
    if (model) shades[model.covers].cover(model);
  }

  function schedule() {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(evaluate);
  }

  /** Turn to the greyed side as it is: it becomes the live one. */
  function switchTo(side) {
    setFocusedSide(side);
    evaluate();
    FOCUS_SIDE[side]();
  }

  /** Move the page and leave the chat open over it. A refusal changes nothing. */
  async function openPage({ route }) {
    const accepted = await go(route, { newEntry: true, beforeCommit: () => { keepPanelOverPage(route); } });
    if (accepted !== false) switchTo(PAGE_SIDE);
  }

  function openChat(row) {
    if (openConversation(row) === true) switchTo(CHAT_SIDE);
  }

  /** An agent of the open page only changes the chat; one of another place
   *  brings its page along, so a pick never leaves the sides apart. */
  function pickAgent(row) {
    const place = placeOf(App.route, feed);
    if (place && belongs(agentChat(row), place)) openChat(row);
    else void openConversationPage(row.route, go);
  }

  const ACTS = {
    [AGENT_CHOICE]: ({ row }) => openChat(row),
    [TASKS_CHOICE]: (_choice, button) => tasksMenu.toggle(button),
    [PICK_CHOICE]: (_choice, button) => openAgentsMenu(button, { pick: pickAgent }),
  };

  function onPress(event, { spent }) {
    if (!model) return;
    const button = event.target.closest("[data-shade-choice]");
    const choice = button && model.choices[Number(button.dataset.shadeChoice)];
    if (choice) (ACTS[choice.act] || openPage)(choice, button);
    else if (!spent) switchTo(model.covers);
  }

  /** Opening the floating panel on a conversation is turning to it. */
  function onLayout(state, previous) {
    const floated = layoutFloats() && previous.effective === state.effective;
    if (floated && paneVisibility(state).detail && !paneVisibility(previous).detail) setFocusedSide(CHAT_SIDE);
    schedule();
  }

  // The gate hides the chat and renders into the page (views/gate.js).
  const gate = new MutationObserver(schedule);
  gate.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  const stops = [
    watchFocusedSide(), subscribeFocusedSide(schedule), subscribeChat(schedule), subscribeConversation(schedule),
    subscribeLayout(onLayout), () => gate.disconnect(), tasks.dispose, tasksMenu.dispose,
    subscribeFeed((next) => {
      feed = next;
      schedule();
    }),
  ];
  return () => {
    disposed = true;
    for (const stop of stops) stop?.();
    for (const shade of Object.values(shades)) shade.dispose();
  };
}
