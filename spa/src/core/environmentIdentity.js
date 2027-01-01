// Cached, device-qualified identity shared by navigation and inbox renderers.
import { iconChoice, iconImageUrl } from "./iconStore.js";
import { ICON_PROJECT } from "./icons.js";
import { deviceKey } from "./deviceKey.js";
import { projectDeviceName } from "./projectDevice.js";
import { esc } from "./text.js";

export const environmentIdOf = (row) => row.environment_id || row.id;
export const environmentKeyOf = (row) => deviceKey(row.deviceId, environmentIdOf(row));
export const environmentNavigationSupported = (context, deviceId) => context?.support?.[deviceId] === true;

export function projectEnvironmentIdentity(project, projects = [], context = {}) {
  if (!project?.environment_id || !environmentNavigationSupported(context, project.deviceId)) return null;
  const key = deviceKey(project.deviceId, project.environment_id);
  const environment = (context.environments || []).find((row) => environmentKeyOf(row) === key);
  const siblings = projects.filter((row) => row.deviceId === project.deviceId && row.environment_id === project.environment_id);
  return environmentProjectIdentity(project, environment, siblings, context);
}

function environmentProjectIdentity(project, environment, siblings, context) {
  const count = Math.max(environment?.project_ids?.length || 0, siblings.length);
  return {
    ...ownerOf(project),
    key: deviceKey(project.deviceId, project.environment_id), environmentName: environment?.name || project.environment_name || project.environment_id,
    projectName: project.name || project.id, showEnvironment: count > 1,
    deviceLabel: projectDeviceName(project, context.devices),
  };
}

export const projectIdentityText = (identity) => identity.showEnvironment
  ? `${identity.environmentName} › ${identity.projectName}` : identity.projectName;

/** FNV-1a over the device-qualified environment key: stable across tabs/reloads. */
function badgeHue(key) {
  let hash = 2166136261;
  for (const character of key) hash = Math.imul(hash ^ character.codePointAt(0), 16777619);
  return (hash >>> 0) % 12 + 1;
}

function badgeLetters(name) {
  const letters = String(name || "").match(/\p{L}/gu) || [];
  return letters.slice(0, 2).map(letter => {
    const uppercase = letter.toUpperCase();
    return Array.from(uppercase).length === 1 ? uppercase : letter;
  }).join("") || "?";
}

/** One existing sixteen-pixel SVG slot; cached identity alone determines paint.
 * Generated content paints the letters without adding DOM text to labels.
 * key is deviceKey(deviceId, environmentId), never a project/workspace key. */
export function identityBadgeHtml(badge, kind = "project") {
  if (kind === "project" && badge.projectId && badge.deviceId) return projectMarkHtml(badge);
  return letterBadgeHtml(badge, kind);
}

function letterBadgeHtml({ key, name }, kind = "project") {
  const hue = badgeHue(key);
  return `<svg class="identity-kind identity-badge" data-kind="${esc(kind)}" data-hue="${hue}" style="--identity-hue:var(--badge-${hue})" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect width="16" height="16" rx="3"></rect><foreignObject width="16" height="16"><span xmlns="http://www.w3.org/1999/xhtml" class="identity-letters" data-glyph="${esc(badgeLetters(name))}"></span></foreignObject></svg>`;
}

const FALLBACK = {
  badge: letterBadgeHtml,
  folder: () => ICON_PROJECT,
  empty: () => '<span hidden></span>',
};

// Only the few facts needed to redraw this mark, never the surrounding row,
// its message or image data. A live change leaves controls and focus intact.
export function markIdentity(html, facts) {
  const attrs = `data-icon-owner="${esc(JSON.stringify(facts))}"`;
  return html.replace(/<(svg|span)\b/u, (_, tag) => `<${tag} ${attrs}`);
}

export function projectMarkHtml({ deviceId, projectId, key, name }, fallback = "badge") {
  const badge = { deviceId, projectId, key, name };
  if (!Object.hasOwn(FALLBACK, fallback)) return "";
  if (!projectId || !deviceId) return FALLBACK[fallback](badge);
  return markIdentity(customIconHtml(badge) || FALLBACK[fallback](badge), { deviceId, badge, fallback });
}

export function customIconHtml({ deviceId, projectId, agentId }) {
  const choice = iconChoice(deviceId, projectId, agentId);
  const image = iconImageUrl(deviceId, projectId, agentId);
  const emoji = choice.kind === "emoji" && choice.emoji;
  if (!image && !emoji) return "";
  const content = image
    ? `<img xmlns="http://www.w3.org/1999/xhtml" class="identity-image" src="${esc(image)}" alt="" draggable="false">`
    : `<span xmlns="http://www.w3.org/1999/xhtml" class="identity-emoji" data-glyph="${esc(emoji)}"></span>`;
  return `<svg class="identity-kind identity-custom" data-kind="${agentId ? "agent" : "project"}" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><foreignObject width="16" height="16">${content}</foreignObject></svg>`;
}

const ownerOf = row => ({ deviceId: row.deviceId, projectId: row.project_id || row.id });

// The stable hue is shared by siblings. Their explicit choices never are.
const rowBadgeIdentity = row => ({
  ...ownerOf(row), key: deviceKey(row.deviceId, row.environment_id || row.id || row.project_id), name: row.name,
});
export const rowIdentityBadgeHtml = (row, kind = row.kind) => identityBadgeHtml(rowBadgeIdentity(row), kind);

/** The badge a cached project wears everywhere: in the toolbar, on its Inbox
 * heading and as its own agent's icon. Null until the cache holds its name. */
export const projectBadgeIdentity = (project) => (project?.name ? rowBadgeIdentity(project) : null);

/** The same badge for the project a feed holds under `projectKey`. */
export const projectBadgeAt = (feed, projectKey) =>
  projectBadgeIdentity(feed?.projects?.find((project) => project.projectKey === projectKey));

/** What changes when that badge does, for a painter that compares before drawing. */
export const projectBadgeSignature = (badge) => (badge ? `${badge.key}:${badge.name}` : "");

export const projectIdentityHtml = (identity) => `${identityBadgeHtml({ ...identity, name: identity.projectName })}${esc(projectIdentityText(identity))}`;
