// What the composer says about the reader's place before a message goes out.
//
// A message carries where its writer was standing: the page, the diff, the
// selection. That only means something to an agent working in the same place,
// so a surface that can show a conversation over another project's page (the
// inbox's panel) tells the composer both places, and the store it hands over
// already holds nothing when they differ. This module only finds the words:
// the reader is told that nothing is shared, and why, instead of being left to
// work out that the chips are missing.
//
// `share()` is the surface's: `{ shared, conversation, standing }`, each place
// a `{ deviceId, projectId }` and `standing` null where the reader is on no
// project's page. A surface that only ever shows a conversation over its own
// page gives no `share`, and its composer says nothing more than it did.

import { ICON_LINK, ICON_LINK_OFF } from "./icons.js";

/// Why the page the reader is on is not the conversation's, most telling
/// first: another machine's page is elsewhere whatever project it shows.
function reasonOf({ conversation, standing }) {
  if (!standing) return "";
  if (standing.deviceId !== conversation?.deviceId) return "Different device";
  if (standing.projectId !== conversation?.projectId) return "Different project";
  return "";
}

/// What there is to say, or null where no surface gates the composer.
export function contextGateOf(share) {
  if (!share) return null;
  if (share.shared) return { shared: true, label: "Context", reason: "" };
  return { shared: false, label: "No context shared", reason: reasonOf(share) };
}

const GATE_FORMS = {
  true: { state: "open", shape: "", icon: ICON_LINK },
  false: { state: "closed", shape: " is-closed", icon: ICON_LINK_OFF },
};

/// The line's leading words. A shared place with nothing on it says nothing,
/// as it always has; an unshared one always says so.
export function contextGateHtml(share, hasItems) {
  const gate = contextGateOf(share);
  if (!gate || (gate.shared && !hasItems)) return "";
  const form = GATE_FORMS[gate.shared];
  const why = gate.reason ? ` <span class="composer-context-why">· ${gate.reason}</span>` : "";
  return `<span class="composer-context-gate${form.shape}" data-context-gate="${form.state}">${form.icon}<span class="composer-context-label">${gate.label}</span>${why}</span>`;
}
