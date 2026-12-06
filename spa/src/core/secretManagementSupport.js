import { taskSecretsAvailable } from "./taskSecretSupport.js";

const operations = new Set(["secrets.inventory", "secrets.edit"]);
const scopedActions = new Set(["secrets.audit", "secrets.revoke"]);

export function usesSecretManagement(method, params) {
  return operations.has(method) || scopedActions.has(method) && Object.hasOwn(params?.scope || {}, "kind");
}

export function secretManagementSupport(capabilities) {
  const management = capabilities?.secrets?.management === true;
  return Object.freeze({
    management,
    environment: management && capabilities.secrets.environmentScope === true,
    taskAttachments: management && taskSecretsAvailable(capabilities),
  });
}

export function supportsManagementCoverage(support, { mode, include_environment, include_task_attachments }) {
  const inherited = mode === "agent" && include_environment;
  // Task-origin project grants can shadow inherited grants in an effective read.
  return support?.management === true
    && (!(mode === "environment" || include_environment) || support.environment === true)
    && (!(include_task_attachments || inherited) || support.taskAttachments === true);
}

function editCoverage({ source, destination }) {
  const selectors = [source?.scope, destination?.grant?.scope];
  return {
    include_environment: selectors.includes("environment"),
    include_task_attachments: selectors.includes("task_attachments"),
  };
}

function managementCoverageFor(method, params) {
  if (method === "secrets.inventory") return params;
  if (!scopedActions.has(method)) return editCoverage(params);
  const mode = params.scope?.kind;
  return { mode, include_task_attachments: mode === "task" };
}

export function managementCallSupported(capabilities, method, params) {
  return supportsManagementCoverage(secretManagementSupport(capabilities), managementCoverageFor(method, params ?? {}));
}
