import { PHONE_UP_TO } from "../layoutModel.js";
import { createVoiceMenu } from "./controlMenu.js";
import { voiceErrorMessage } from "./status.js";
import { mountControlView } from "./controlView.js";
import "../../styles/voice-agent.css";

const IGNORED = "Was that for voice? Press Answer to get a reply.";
const modalSelector = '#scrim.show, dialog:modal, [aria-modal="true"]';

function documentHasModal() {
  return [...document.querySelectorAll(modalSelector)].some(element =>
    !element.closest("[hidden]") && element.getClientRects().length
    && element.checkVisibility?.({ visibilityProperty: true }) !== false);
}

const modalNode = (node) => node instanceof Element
  && (node.matches("#scrim, dialog, [aria-modal]") || node.querySelector("dialog, [aria-modal]"));

function watchModalAvailability(update) {
  const tree = new MutationObserver((records) => {
    if (records.some(record => modalNode(record.target) && record.type === "attributes"
      || [...record.addedNodes, ...record.removedNodes].some(modalNode))) update();
  });
  tree.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["open", "hidden", "aria-modal"],
  });
  const flags = new MutationObserver(update);
  for (const node of [document.body, document.querySelector("#scrim")]) {
    if (node) flags.observe(node, { attributes: true, attributeFilter: ["class"] });
  }
  return () => { tree.disconnect(); flags.disconnect(); };
}

function mountViews(controller) {
  const phone = window.matchMedia(`(max-width: ${PHONE_UP_TO}px)`);
  const phoneHost = document.querySelector("#voice-mobile");
  const desktopHost = document.querySelector("#voice-desktop");
  const shown = () => !document.body.classList.contains("gated");
  const allowed = () => shown() && !documentHasModal();
  const menu = createVoiceMenu(controller, allowed);
  const live = document.createElement("div");
  live.className = "sr-only";
  live.setAttribute("role", "status");
  document.body.append(live);
  let announced = "";
  let desktop;
  let mobile;
  let hasModal = documentHasModal();

  function removeDesktop() {
    if (!desktop) return;
    menu.close();
    desktop.dispose();
    desktop = null;
    desktopHost.hidden = true;
    desktopHost.inert = false;
  }

  function paintDesktop(state, shown, blocked) {
    if (!shown || !desktopHost) { removeDesktop(); return; }
    desktop ||= mountControlView(desktopHost, controller, { menu });
    if (desktopHost.hidden) desktopHost.hidden = false;
    if (desktopHost.inert !== blocked) desktopHost.inert = blocked;
    desktop.paint(state);
  }

  function paintPhone(state, shown, blocked) {
    if (!shown || !phoneHost) {
      removePhone();
      return;
    }
    mobile ||= mountControlView(phoneHost, controller, { phone: true, menu });
    if (phoneHost.hidden) phoneHost.hidden = false;
    mobile.paint(state, blocked);
  }

  function removePhone() {
    if (!mobile) return;
    menu.close();
    const previous = mobile;
    mobile = null;
    phoneHost.hidden = true;
    previous.dispose();
  }

  function announce(state) {
    const status = state.error ? voiceErrorMessage(state.error)
      : ({ opening: "Starting voice", live: "Voice session started" }[state.connection] || "");
    // Once announced, a status isn't repeated when the offer to answer ends.
    const next = state.ignored ? IGNORED : status === announced ? live.textContent.replace(IGNORED, "") : status;
    announced = status;
    if (live.textContent !== next) live.textContent = next;
  }

  function paint() {
    const state = controller.state();
    const visible = shown();
    const blocked = visible && hasModal;
    if (blocked) menu.close();
    if (blocked && state.pressed) { controller.release(); return; }
    paintDesktop(state, visible && !phone.matches, blocked);
    // Removing the desktop controls lets go of a held button.
    const latest = controller.state();
    paintPhone(latest, visible && phone.matches, blocked);
    menu.closeIfStale();
    announce(latest);
  }

  const unwatchModal = watchModalAvailability(() => { hasModal = documentHasModal(); paint(); });
  phone.addEventListener("change", paint);
  return {
    paint,
    dispose() {
      unwatchModal();
      phone.removeEventListener("change", paint);
      menu.close();
      removeDesktop();
      removePhone();
      live.remove();
    },
  };
}

/** One presentation binding to the caller's controller at either width. */
export function mountVoiceControls(controller) {
  let views;
  function update() {
    if (!controller.state().enabled) {
      const previous = views;
      views = null;
      previous?.dispose();
      return;
    }
    views ||= mountViews(controller);
    views.paint();
  }
  const unsubscribe = controller.subscribe(update);
  update();
  return () => { unsubscribe(); views?.dispose(); };
}
