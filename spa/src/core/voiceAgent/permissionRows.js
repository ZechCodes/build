const row = (key, label, initial, ...tools) => Object.freeze({ key, label, initial, tools: Object.freeze(tools) });

export const VOICE_PERMISSION_ROWS = Object.freeze([
  row("lookup", "Look things up", "always", "get_context", "list_devices", "list_environments",
    "list_projects", "list_workspaces", "list_agents", "find_tasks", "status", "read_task",
    "recent_messages", "read_review", "list_requests"),
  row("navigate", "Open pages", "always", "navigate", "open_request"),
  row("create", "Create a task", "ask", "create_task"),
  row("status", "Change task status", "ask", "change_task_status"),
  row("assign", "Assign a task", "ask", "assign_task"),
  row("message", "Message an agent", "ask", "send_instruction"),
  row("answer", "Answer an approval request", "ask", "answer_request"),
  row("verdict", "Submit a review verdict", "ask", "submit_verdict"),
]);

export const VOICE_PERMISSION_CHOICES = Object.freeze({ always: "Always", ask: "Ask", never: "Never" });

const rowsByTool = new Map(VOICE_PERMISSION_ROWS.flatMap(({ key, tools }) => tools.map((tool) => [tool, key])));

const isChoice = (value) => typeof value === "string" && Object.hasOwn(VOICE_PERMISSION_CHOICES, value);

export function voicePermission(permissions, tool) {
  const row = rowsByTool.get(tool);
  if (!row) return "never";
  const value = permissions?.[row];
  return isChoice(value) ? value : "ask";
}

/** Only looking things up is free of effects the user would have to ask for. */
export const voiceToolOnlyReads = (tool) => rowsByTool.get(tool) === "lookup";

export function validVoicePermissions(values) {
  return Object.fromEntries(VOICE_PERMISSION_ROWS
    .filter(({ key }) => isChoice(values?.[key]))
    .map(({ key }) => [key, values[key]]));
}
