// A conditional edge cannot be translated to a legacy Done dependency.
export const TASK_APPROVAL_WAIT_UPDATE = "Update this device’s bridge to use conditional prerequisites.";

export function needsTaskApprovalWait(method, params) {
  return (method === "tasks.create" || method === "tasks.waiting_on.add")
    && Array.isArray(params?.waiting_on)
    && params.waiting_on.some((edge) => edge !== null && typeof edge === "object");
}
