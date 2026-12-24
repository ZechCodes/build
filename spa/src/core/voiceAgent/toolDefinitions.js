const word = { type: "string" };
const number = { type: "integer" };
const said = (description) => ({ type: "string", description });
const target = (what, open) => said(`ID or ${what}.${open ? ` Leave out for the ${open} open on screen.` : ""}`);

const device = said("Only in this device. ID or name.");
const environment = said("Only in this environment. ID or name.");
const project = said("Only in this project. ID or name.");
const offset = { type: "integer", description: "Start here to continue a list: next_offset from the last answer." };
const query = said("Words in the name or title. Leave out to list all.");
const task = target("#number or title", "task");

const tool = (name, description, properties = {}, required = []) => ({
  name, description,
  parameters: { type: "object", properties, required, additionalProperties: false },
});

export const VOICE_TOOLS = Object.freeze([
  tool("get_context", "What is open on screen now: project, workspace, task, and the agent whose chat is open, with IDs."),
  tool("list_devices", "List the user's devices, the computers that run Build.", { offset }),
  tool("list_environments", "List environments and the device each is on.", { device, offset }),
  tool("list_projects", "List projects and the environment and device each is in.", { query, device, environment, offset }),
  tool("list_workspaces", "List workspaces and the project, environment and device each is in.",
    { query, device, environment, project, offset }),
  tool("list_agents", "List agents: where each one is, whether it is working, and the task it has.",
    { query, status: said("working, idle or ended."), device, environment, project, offset }),
  tool("find_tasks", "List or find tasks, everywhere or in one place.",
    { query: said("#number, or words in the title. Leave out to list all."),
      status: said("Task column, such as In progress, In review or Done."), device, environment, project, offset }),
  tool("status", "Read the status of one project, workspace, task or agent, and where it is.",
    { name: said("ID, name, or #number for a task. Leave out for what is open on screen.") }),
  tool("read_task", "Read a task: its text, its recent comments and, in full, what it asks the user.",
    { task: said("ID, #number or title, or the ID of one of its requests. Leave out for the task open on screen.") }),
  tool("recent_messages", "Read the latest messages in the chat with an agent.", { agent: target("name", "chat") }),
  tool("read_review", "Read a task's saved review: revision, verdict and changed files.", { task }),
  tool("list_requests", "List what is waiting on the user: questions and approvals agents have asked for.",
    { device, environment, project, offset }),
  tool("navigate", "Open a page in Build. For a review file, give the exact revision, directory, range and path.",
    { name: said("ID, name, or #number for a task."), kind: said("project, workspace, task, agent or review."), device, project,
      revision: number, directory: word, range: word, path: word }),
  tool("open_request", "Open a pending request so the user can decide.",
    { request: target("the task's #number or title", "task") }),
  tool("send_instruction", "Send a message to one agent. Use its ID when you have one.",
    { agent: said('ID or name. Use "this agent" only when the user means the chat open on screen. If they did not say who, ask.'), text: word },
    ["agent", "text"]),
  tool("answer_request", "Reply to one pending request.", { request: target("the task's #number or title"), text: word }, ["request", "text"]),
  tool("create_task", "Create a task. It goes in the project open on screen unless another project is named.",
    { title: word, body: word, project: said("ID or name, only when one is named. Leave out for the project open on screen.") }, ["title"]),
  tool("submit_verdict", "Submit approve, request_changes or reject for the exact saved review revision. Build asks the user to confirm.",
    { task: target("#number or title"), revision: number, verdict: word, summary: word }, ["task", "revision", "verdict"]),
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

const listed = (keys) => keys.length ? keys.join(", ") : "nothing";

/** What a tool needs, for a call that left something out or made something up. */
export function voiceToolUsage(name, definitions = byName) {
  const schema = definitions.get(name)?.parameters;
  if (!schema) return "There is no such tool.";
  return `${name} needs ${listed(schema.required)}. It takes only ${listed(Object.keys(schema.properties))}.`;
}
