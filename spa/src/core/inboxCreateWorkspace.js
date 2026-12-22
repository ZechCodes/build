// Cutting the workspace a new agent stands in, once.
//
// The request and its operation id are saved before they are sent
// (core/inboxPendingAgents.js). On a bridge that keeps durable writes the call
// goes through the device's write service under that id, so a lost reply or a
// reload is settled by asking what became of the operation. A reply to
// `workspace.create` only says it was accepted there: the workspace exists when
// the write is confirmed. Where the outcome cannot be learned, the request is
// never sent again.

import { deviceWriteOperations } from "./writeOperationRuntime.js";
import { operationFailure, provenExpiredFailure, expiredOperationFailure, terminalWrite } from "./writeOperationIntent.js";

export const UNRESOLVED_WORKSPACE = "The new workspace may already exist, so Build won’t create it again. "
  + "If it is listed under “In a workspace”, choose it there, or start over.";

const unresolvedWorkspace = (cause) => Object.assign(new Error(UNRESOLVED_WORKSPACE, { cause }), { uncertain: true });

export const newWorkspaceRequest = (project, draft) => ({
  operationId: globalThis.crypto.randomUUID(),
  deviceId: project.deviceId,
  params: { project_id: project.projectId, name: draft.workspaceName.trim() },
});

const isFor = (request, project) =>
  request.deviceId === project.deviceId && request.params.project_id === project.projectId;

const settled = (row) => Boolean(row) && (terminalWrite(row) || Boolean(row.unresolved));

/** The operation's row once its outcome is known, or known to be unknowable. */
const settledWrite = (service, operationId) => watchedWrite(service, operationId)
  .catch((error) => { throw unresolvedWorkspace(error); });

function watchedWrite(service, operationId) {
  return new Promise((resolve, reject) => {
    const stop = service.subscribe((rows) => offer(rows.find((row) => row.operationId === operationId)));
    function offer(row) {
      if (!settled(row)) return;
      stop();
      resolve(row);
    }
    service.get(operationId).then(offer, (error) => {
      stop();
      reject(error);
    });
  });
}

function identified(answer) {
  const workspace = answer?.workspace || answer;
  const id = workspace?.workspace_id || workspace?.id;
  if (!id) throw unresolvedWorkspace();
  return { ...workspace, id };
}

function workspaceFrom(row) {
  if (row.state === "succeeded") return identified(row.confirmation?.result);
  if (provenExpiredFailure(row)) throw expiredOperationFailure(row);
  const failure = row.state === "failed" ? operationFailure(row.confirmation) : null;
  if (!failure || failure.uncertain) throw unresolvedWorkspace(failure);
  throw failure;
}

/** The write service's row for `request`, or null when it holds none. */
async function retainedWrite(service, request) {
  try { return (await service?.get(request.operationId)) || null; }
  catch (error) { throw unresolvedWorkspace(error); }
}

async function sendRequest({ call, service, request }) {
  let answer;
  try {
    answer = await call("workspace.create", request.params, { operationId: request.operationId });
  } catch (error) {
    if (await retainedWrite(service, request)) return workspaceFrom(await settledWrite(service, request.operationId));
    throw error?.uncertain ? unresolvedWorkspace(error) : error;
  }
  if (answer?.phase !== "ack") return identified(answer);
  if (!service) throw unresolvedWorkspace();
  return workspaceFrom(await settledWrite(service, request.operationId));
}

/** Learn what became of a request an earlier press sent. */
async function resumeRequest(service, request) {
  const row = await retainedWrite(service, request);
  if (!row) throw unresolvedWorkspace();
  return workspaceFrom(await settledWrite(service, request.operationId));
}

/**
 * The confirmed workspace `request` cut.
 *
 * `resumed` says an earlier press already sent it, so it is only asked after.
 * An error with `uncertain` set means the workspace may exist; any other means
 * it does not.
 */
export async function requestedWorkspace({ call, project, request, resumed = false }) {
  const service = deviceWriteOperations(request.deviceId);
  if (!resumed) return sendRequest({ call, service, request });
  if (!isFor(request, project)) throw unresolvedWorkspace();
  return resumeRequest(service, request);
}
