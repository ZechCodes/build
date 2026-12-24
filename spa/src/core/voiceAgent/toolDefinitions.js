const word = { type: "string" };
const number = { type: "integer" };
const optionalSearch = { query: word, offset: number };
const handle = { handle: word };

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
  tool("find_tasks", "Find tasks by title or number. Use the project handle to look up an exact task number.", { ...optionalSearch, project: word }),
  tool("find_conversations", "Find agent or task conversations by name or task title.", optionalSearch),
  tool("status", "Read the status of a project, workspace, task, or agent by handle.", handle, ["handle"]),
  tool("read_task", "Read a task and its recent comments by task handle.", handle, ["handle"]),
  tool("recent_messages", "Read recent visible messages in the agent conversation identified by the handle.", handle, ["handle"]),
  tool("read_review", "Read the current saved review revision, verdict, and a bounded list of changed files.", handle, ["handle"]),
  tool("list_requests", "List pending requests that can be opened in Build.", { offset: number }),
  tool("navigate", "Open a matching Build page by its handle or full name. For review files, specify the exact revision, directory, range and path.",
    { ...handle, name: word, kind: word, device: word, revision: number, directory: word, range: word, path: word }),
  tool("open_request", "Open the decision surface for this request handle.", handle, ["handle"]),
  tool("send_instruction", "Send plain text to the agent identified by this conversation handle.", { ...handle, text: word }, ["handle", "text"]),
  tool("answer_request", "Reply to the specified open request with plain text.", { ...handle, text: word }, ["handle", "text"]),
  tool("create_task", "File an unassigned backlog task in the project identified by its handle.", { ...handle, title: word, body: word }, ["handle", "title"]),
  tool("submit_verdict", "Submit approve, request_changes, or reject for the exact current saved review revision after Build's review confirmation.",
    { ...handle, revision: number, verdict: word, summary: word }, ["handle", "revision", "verdict"]),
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

export function parseVoiceArguments(name, args, definitions = byName) {
  const schema = definitions.get(name)?.parameters;
  if (!schema || !args || typeof args !== "object" || Array.isArray(args)) return null;
  if (!schema.required.every((key) => Object.hasOwn(args, key))) return null;
  return Object.entries(args).every(([key, value]) => Object.hasOwn(schema.properties, key)
    && validValue(key, value, schema.properties[key].type)) ? args : null;
}
