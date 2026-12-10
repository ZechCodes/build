export function taskAction(host, action) {
  return host.querySelector(`[data-task-more-menu] [data-action="${action}"]`);
}

export function chooseTaskAction(host, action) {
  host.querySelector("button[data-task-more]").click();
  taskAction(host, action).click();
}

export function openTaskInfo(host) {
  chooseTaskAction(host, "info");
  return host.ownerDocument.querySelector("#task-info-scrim [role=dialog]");
}
