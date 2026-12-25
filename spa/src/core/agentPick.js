// Choosing an agent from the Agents menu, from the project bar or from the
// shade over a chat (#550).
//
// An agent that goes with the open page only changes the chat: the page is not
// left, so its scroll, tabs and unsaved edits stay and Back has no new step.
// That is
//   - a project agent or worker, on any page of its project;
//   - a workspace agent, on its workspace's pages and its project's task pages.
// Any other agent brings its own page along.
//
// Narrower than what the shade calls belonging (core/mismatchShadeModel.js): a
// workspace agent may stand beside its project's files ungreyed, but choosing
// it there goes to its workspace.

import { App, go } from "../app.js";
import { focusConversation, openConversation, openConversationPage } from "./conversationHost.js";
import { workspaceKey } from "./deviceKey.js";
import { navigationDestinationOf } from "./navigationRoutes.js";

const TASKS_TAB = "tasks";

/** A project's task list, or one of its tasks. */
const isTaskPage = ({ name, tab = TASKS_TAB }) => name === "trackerTask" || (name === "project" && tab === TASKS_TAB);

const goesWithPage = {
  project: (_place, route) => isTaskPage(route),
  workspace: (place, _route, row) => place.key === workspaceKey(row.deviceId, row.workspaceId),
};

function keepsPage(row, route) {
  const place = navigationDestinationOf(route);
  if (place?.projectKey !== row.projectKey) return false;
  return !row.workspaceId || goesWithPage[place.kind](place, route, row);
}

/** Show a chosen agent's chat, and put the reader in it. */
export function pickAgent(row) {
  if (!keepsPage(row, App.route)) void openConversationPage(row.route, go);
  else if (openConversation(row) === true) focusConversation();
}
