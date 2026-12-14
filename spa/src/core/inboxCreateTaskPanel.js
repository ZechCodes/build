// The task half of the inbox's create modal: the tracker's own task composer
// (core/taskComposer.js), with its text, attachments and assignment, mounted
// for the chosen project.
//
// The board's columns and labels come from the tracker's cache for that
// project, and the agents a task can go to come from the inbox feed. Both
// paint from what is already held. A project whose board has never been read
// offers the default columns and no labels.

import "../styles/tasks.css";
import { openTaskComposer } from "./taskComposer.js";
import { creationCall } from "./inboxDevices.js";
import { assignableAgents, assigneeOptions } from "./trackerAssignee.js";
import { readProjectColumns } from "./projectColumnsCache.js";
import { readTasksCached } from "./trackerCache.js";
import { labelsOf } from "./trackerFilters.js";
import { columnsOf } from "./trackerModel.js";

async function boardOf(project) {
  const [columns, tasks] = await Promise.all([
    readProjectColumns(project.deviceId, project.projectId).catch(() => null),
    readTasksCached(project.deviceId, project.projectId).catch(() => null),
  ]);
  return { columns: columnsOf(columns), labels: labelsOf(tasks?.value?.tasks) };
}

const feedOf = (options) => ({
  projects: options.projects || [],
  workspaces: options.workspaces || [],
  items: options.items || [],
});

/** Mount the composer for `project` into `host`. */
export function mountTaskPanel(host, { project, options, finish }) {
  let composer = null;
  let disposed = false;

  void boardOf(project).then(({ columns, labels }) => {
    if (disposed) return;
    composer = openTaskComposer(host, {
      projectId: project.projectId,
      deviceId: project.deviceId,
      projectName: project.label,
      columns,
      labels,
      options: assigneeOptions(assignableAgents(feedOf(options), project.key)),
      callRpc: creationCall(project.deviceId),
      onFiled: (answer, outcome) => options.onTaskFiled?.(answer, outcome),
      onClosed: () => {
        if (!disposed) finish(null);
      },
    });
    composer.syncSecrets?.();
  });

  return {
    dispose: () => {
      disposed = true;
      // `close`, not Cancel: the draft is kept for the next time.
      composer?.close();
    },
  };
}
