import { projectIsArchived } from "../core/archivedProjectModel.js";
import { isolationFieldHtml, projectIsolationTarget, startIsolationEditor } from "../core/isolation.js";
import { mountScopedCompactionEditor, scopedCompactionEditorHtml } from "../core/scopedCompactionEditor.js";

const compaction = { scope: "project", prefix: "project-compaction" };

export function projectAgentDefaultsHtml() {
  return `<div class="project-settings-section">
    <section data-patch-key="isolation" aria-label="Work isolation">
      ${isolationFieldHtml("project-settings-isolation")}
      <p class="sub">Changes apply to new tasks. Existing checkouts keep their current isolation.</p>
    </section>
    ${scopedCompactionEditorHtml({ ...compaction, routed: true })}
  </div>`;
}

export function mountProjectAgentDefaults(host, { context, project, environments, current }) {
  const { deviceId, rpc: callRpc } = context;
  const isolation = startIsolationEditor(host, {
    deviceId, callRpc, current, target: projectIsolationTarget(project), fromProjectRecord: true,
    presentation: state => {
      const environment = environments()?.find(row => (row.environment_id || row.id) === state.environment_id);
      return {
        inheritLabel: projectIsolationTarget({ ...state, environment_name: environment?.name || state.environment_name }).inheritLabel,
        readOnly: projectIsArchived(state),
      };
    },
  });
  const editor = mountScopedCompactionEditor(host, {
    ...compaction, deviceId, callRpc, ownerId: project.project_id,
  });
  return {
    repaint: isolation.repaint,
    dispose() {
      isolation.dispose();
      editor.dispose();
    },
  };
}
