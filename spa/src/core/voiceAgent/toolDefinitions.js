const word = { type: "string" };
const number = { type: "integer" };
const optionalSearch = { query: word, offset: number };
const named = (description) => ({ type: "string", description });
const openTask = named("Task title or #number. Leave out for the task open on screen.");
const taskNamed = named("Task title or #number.");
const agentNamed = named("Agent name.");
const requestNamed = named("Title or #number of the task that has the request.");

const tool = (name, description, properties = {}, required = []) => ({
  name, description,
  parameters: { type: "object", properties, required, additionalProperties: false },
});

export const VOICE_TOOLS = Object.freeze([
  tool("get_context", "Get the current Build project, workspace, task, and selected conversation."),
  tool("list_devices", "List the names of paired Build devices.", { offset: number }),
  tool("list_environments", "List connected work environments in Build.", { offset: number }),
  tool("list_workspaces", "List named workspaces and their project and machine.", optionalSearch),
  tool("list_agents", "List agents and their current status.", optionalSearch),
  tool("find_tasks", "Find tasks by title or number, everywhere or in one project.",
    { ...optionalSearch, project: named("Project name. Leave out to search every project.") }),
  tool("find_conversations", "Find agent or task conversations by name or task title.", optionalSearch),
  tool("status", "Read the status of a project, workspace, task, or agent.",
    { name: named("Name, or #number for a task. Leave out for what is open on screen.") }),
  tool("read_task", "Read a task and its recent comments.", { task: openTask }),
  tool("recent_messages", "Read recent visible messages in a conversation with an agent.",
    { agent: named("Agent name. Leave out for the conversation open on screen.") }),
  tool("read_review", "Read the current saved review revision, verdict, and a bounded list of changed files.", { task: openTask }),
  tool("list_requests", "List pending requests that can be opened in Build.", { offset: number }),
  tool("navigate", "Open a Build page by name. For review files, specify the exact revision, directory, range and path.",
    { name: named("Project, workspace, task or agent name, or #number for a task."), kind: word, device: word, revision: number, directory: word, range: word, path: word }),
  tool("open_request", "Open a pending request so the person can decide.",
    { request: named("Title or #number of the task that has the request. Leave out for the task open on screen.") }),
  tool("send_instruction", "Send plain text to an agent.", { agent: agentNamed, text: word }, ["agent", "text"]),
  tool("answer_request", "Reply to one pending request with plain text.", { request: requestNamed, text: word }, ["request", "text"]),
  tool("create_task", "Create a task in Build. It goes in the project open on screen unless another project is named.",
    { title: word, body: word, project: named("Project name, only when one is named. Leave out for the project open on screen.") }, ["title"]),
  tool("submit_verdict", "Submit approve, request_changes, or reject for the exact current saved review revision after Build's review confirmation.",
    { task: taskNamed, revision: number, verdict: word, summary: word }, ["task", "revision", "verdict"]),
]);

const byName = new Map(VOICE_TOOLS.map((definition) => [definition.name, definition]));
const encoder = new TextEncoder();
const textFields = new Set(["text", "summary", "body"]);
const fieldLimit = (key) => textFields.has(key) ? 2400 : key === "path" ? 1024 : 192;

function validValue(key, value, type) {
  if (type === "integer") return Number.isSafeInteger(value) && value >= 0;
  return type === "string" && typeof value === "string" && Boolean(value.trim()) && !value.includes("\0")
    && encoder.encode(value).length <= fieldLimit(key);
}

const isBlank = (value) => value === null || typeof value === "string" && !value.trim();

/** A model often sends a field it has nothing for. Blank means left out. */
export function parseVoiceArguments(name, given, definitions = byName) {
  const schema = definitions.get(name)?.parameters;
  if (!schema || !given || typeof given !== "object" || Array.isArray(given)) return null;
  const args = Object.fromEntries(Object.entries(given).filter(([, value]) => !isBlank(value)));
  if (!schema.required.every((key) => Object.hasOwn(args, key))) return null;
  return Object.entries(args).every(([key, value]) => Object.hasOwn(schema.properties, key)
    && validValue(key, value, schema.properties[key].type)) ? args : null;
}
