// The icon an agent wears: the project's own agent wears its project's badge,
// every other one its provider's logo. Harness artwork is trusted, bundled source;
// unknown provider ids receive the app's neutral agent mark rather than
// borrowing a known provider's identity.

import codexIcon from "../assets/harnesses/codex.svg?raw";
import claudeIcon from "../assets/harnesses/claude.svg?raw";
import opencodeIcon from "../assets/harnesses/opencode.svg?raw";
import opencodeDarkIcon from "../assets/harnesses/opencode-dark.svg?raw";
import piIcon from "../assets/harnesses/pi.svg?raw";
import { iconChoice } from "./iconStore.js";
import { identityBadgeHtml, projectMarkHtml, markIdentity, customIconHtml } from "./environmentIdentity.js";
import { ICON_AGENT } from "./icons.js";
import { providerLabel } from "./providerCatalog.js";
import { esc } from "./text.js";

const ICONS_BY_PROVIDER = new Map([
  ["claude", claudeIcon],
  ["claude_adk", claudeIcon],
  ["codex", codexIcon],
  ["codex_app_server", codexIcon],
  ["opencode", opencodeIcon],
  ["pi", piIcon],
  ["pi_rpc", piIcon],
]);

/** Bundled icon markup for a wire provider id, neutral when it is unknown. */
export function harnessIcon(providerId) {
  return ICONS_BY_PROVIDER.get(providerId) || ICON_AGENT;
}

const openCodeIconHtml = () =>
  `<span class="rail-harness-icon-variant rail-harness-icon-light">${opencodeIcon}</span>`
  + `<span class="rail-harness-icon-variant rail-harness-icon-dark">${opencodeDarkIcon}</span>`;

/** A provider's logo as a decorative mark. For an agent, use `agentIconHtml`. */
export function harnessIconHtml(providerId) {
  const knownProvider = ICONS_BY_PROVIDER.has(providerId);
  const icon = providerId === "opencode" ? openCodeIconHtml() : harnessIcon(providerId);
  return `<span class="rail-harness-icon" data-harness-icon="${knownProvider ? providerId : "unknown"}" aria-hidden="true">${icon}</span>`;
}

// A caller with a generic icon keeps it until this agent or its inherited
// project has a choice. Explicit harness and project choices are live.
function inheritedFace({ projectBadge, provider, isProjectAgent, fallback, deviceId, projectId }, explicit) {
  if (!explicit && !isProjectAgent) return "";
  const custom = customIconHtml({ deviceId, projectId });
  if (!custom && (!projectBadge || (fallback && !explicit))) return "";
  const title = provider && isProjectAgent ? `Project Builder · ${providerLabel(provider)}` : "";
  return wrapFace(custom || identityBadgeHtml(projectBadge), "project", title);
}

function faceOf(facts) {
  const { provider, deviceId, projectId, agentId, fallback } = facts;
  const choice = agentId ? iconChoice(deviceId, projectId, agentId) : { kind: "default" };
  const custom = agentId && customIconHtml(facts);
  if (custom) return wrapFace(custom, "custom");
  if (choice.kind === "harness") return harnessIconHtml(provider);
  const inherited = inheritedFace(facts, choice.kind === "project");
  if (inherited) return inherited;
  if (fallback === "robot") return ICON_AGENT;
  if (fallback === "empty") return '<span hidden></span>';
  return harnessIconHtml(provider);
}

function wrapFace(icon, kind, title) {
  const tip = title ? ` title="${esc(title)}"` : "";
  return `<span class="rail-harness-icon" data-harness-icon="${kind}"${tip} aria-hidden="true">${icon}</span>`;
}

export function agentIconHtml(row = {}, fallback = "") {
  const { provider, isProjectAgent, projectBadge, agentId } = row;
  const deviceId = row.deviceId || projectBadge?.deviceId;
  const projectId = row.projectId || projectBadge?.projectId;
  const facts = { provider, isProjectAgent, projectBadge, agentId, deviceId, projectId, fallback };
  const html = faceOf(facts);
  return deviceId && projectId ? markIdentity(html, facts) : html;
}

// Retained chat messages, open menus and tab headers don't necessarily
// re-render on feed invalidation. Patch the decorative marks themselves.
export function repaintIcons(deviceId) {
  for (const node of document.querySelectorAll("[data-icon-owner]")) {
    if (!node.isConnected || node.parentElement?.closest("[data-icon-owner]")) continue;
    const facts = JSON.parse(node.dataset.iconOwner);
    if (facts.deviceId !== deviceId) continue;
    const html = facts.badge ? projectMarkHtml(facts.badge, facts.fallback) : agentIconHtml(facts, facts.fallback);
    const template = document.createElement("template");
    template.innerHTML = html;
    const next = template.content.firstElementChild;
    if (!node.isEqualNode(next)) node.replaceWith(next);
  }
}
