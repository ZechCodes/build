// The icon an agent wears: the project's own agent wears its project's badge,
// every other one its provider's logo. Harness artwork is trusted, bundled source;
// unknown provider ids receive the app's neutral agent mark rather than
// borrowing a known provider's identity.

import codexIcon from "../assets/harnesses/codex.svg?raw";
import claudeIcon from "../assets/harnesses/claude.svg?raw";
import opencodeIcon from "../assets/harnesses/opencode.svg?raw";
import opencodeDarkIcon from "../assets/harnesses/opencode-dark.svg?raw";
import piIcon from "../assets/harnesses/pi.svg?raw";
import { identityBadgeHtml } from "./environmentIdentity.js";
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

/**
 * The mark of one agent wherever agents are told apart by provider, and the one
 * place that chooses between the project's badge and a provider's logo.
 * `isProjectAgent` is what the cached roster says (core/projectPin.js) and
 * `projectBadge` that project's `projectBadgeIdentity`: a caller that cannot
 * tell one of them leaves it out, and the logo stands. The badge's tooltip
 * names the provider the logo would have shown.
 */
export function agentIconHtml({ provider = "", isProjectAgent = false, projectBadge = null } = {}) {
  if (!isProjectAgent || !projectBadge) return harnessIconHtml(provider);
  const title = provider ? ` title="Project Builder · ${esc(providerLabel(provider))}"` : "";
  return `<span class="rail-harness-icon" data-harness-icon="project"${title} aria-hidden="true">${identityBadgeHtml(projectBadge)}</span>`;
}
