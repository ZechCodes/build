import { go } from "../app.js";
import { projectIsArchived } from "../core/archivedProjectModel.js";
import { subscribeCache } from "../core/localCache.js";
import { PROJECT_AGENTS_KIND, readProjectAgents } from "../core/projectAgentsCache.js";
import { conversationRoute } from "../core/router.js";
import { secretInventoryEditor } from "../core/secretEditDialog.js";
import { mountSecretInventory } from "../core/secretInventoryPanel.js";
import { esc } from "../core/text.js";

export function mountProjectSettingsInventory(host, {
  context, projectId, project, ownerId, environments, current, retain, overlay, onEdit,
}) {
  let roster, requestedOwner, generation = 0;
  const inventory = mountSecretInventory(host, {
    context, scope: { mode: "project", project_id: projectId }, current, retain, overlay,
    onEdit: onEdit ?? secretInventoryEditor(context, { project }),
    archived: () => projectIsArchived(project()),
    agentName: id => roster?.agents.find(agent => agent.id === id)?.name || id,
    controls: () => projectControls(project(), environments()),
  });
  const readRoster = async (owner, request) => {
    const next = await readProjectAgents(context.deviceId, owner);
    if (!current() || request !== generation) return;
    roster = next;
    inventory.repaint();
  };
  function refreshRoster() {
    requestedOwner = ownerId();
    void readRoster(requestedOwner, ++generation).catch(() => {});
  }
  const unsubscribe = subscribeCache({ deviceId: context.deviceId }, address => {
    if (address.kind === PROJECT_AGENTS_KIND && address.entityId === ownerId()) refreshRoster();
  });
  const lifetime = new AbortController();
  host.addEventListener("click", event => {
    if (!event.target.closest("[data-project-secret-add]") || !current() || projectIsArchived(project())) return;
    void go(conversationRoute({ kind: "project", deviceId: context.deviceId, projectId, agentId: roster?.pinned_agent_id }));
  }, { signal: lifetime.signal });
  return {
    repaint() {
      if (ownerId() !== requestedOwner) {
        roster = undefined;
        refreshRoster();
      }
      inventory.repaint();
    },
    dispose() {
      generation += 1;
      lifetime.abort();
      unsubscribe();
      inventory.dispose();
      retain("");
    },
  };
}

function projectControls(project, environments) {
  const environment = project.environment_id && environments?.find(row => row.environment_id === project.environment_id);
  const name = environment?.name || project.environment_name || project.environment_id;
  return `<div class="secret-inventory-actions">
    ${projectIsArchived(project) ? '<p class="sub">Archived project</p>' : '<button class="btn" type="button" data-project-secret-add>Add secret in chat</button>'}
    ${name ? `<button class="btn" type="button" data-settings-environment>${esc(name)}</button>` : ""}
  </div>`;
}
