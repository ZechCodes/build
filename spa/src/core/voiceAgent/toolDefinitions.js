import { displayText } from "./displayText.js";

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
  tool("get_context", "What is open on screen now: project, workspace, task, and the agent whose chat is open, with IDs. Also the page in the workspace area and the questions the user can see."),
  tool("list_devices", "List the user's devices, the computers that run Build.", { offset }),
  tool("list_environments", "List environments and the device each is on.", { device, offset }),
  tool("list_projects", "List projects and the environment and device each is in.", { query, device, environment, offset }),
  tool("list_workspaces", "List workspaces and the project, environment and device each is in.",
    { query, device, environment, project, offset }),
  tool("list_agents", "List agents: where each one is, whether it is working, and the task it has.",
    { query, status: said("working, idle or ended."), device, environment, project, offset }),
  tool("find_tasks", "List or find tasks, everywhere or in one place.",
    { query: said("#number, or words in the title. Leave out to list all."),
      status: said("Task column, such as In progress, In review or Done."),
      agent: said('Who has them: ID or name, or "nobody" for unassigned.'), device, environment, project, offset }),
  tool("status", "Read the status of one project, workspace, task or agent, and where it is.",
    { name: said("ID, name, or #number for a task. Leave out for what is open on screen.") }),
  tool("read_task", "Read a task: its text, its recent comments and, in full, what it asks the user.",
    { task: said("ID, #number or title, or the ID of one of its requests. Leave out for the task open on screen.") }),
  tool("recent_messages", "Read the latest messages in the chat with an agent.", { agent: target("name", "chat") }),
  tool("read_review", "Read a task's saved review: revision, verdict and changed files.", { task }),
  tool("list_requests", "List what is waiting on the user: questions and approvals agents have asked for.",
    { device, environment, project, offset }),
  tool("navigate", "Open a page in Build. For a review file, give the exact revision, directory, range and path.",
    { name: said("ID, name, or #number for a task."), kind: said("project, workspace, task, agent or review."),
      device, environment, project, revision: number, directory: word, range: word, path: word }),
  tool("open_request", "Open a pending request so the user can decide.",
    { request: target("the task's #number or title", "task") }),
  tool("send_instruction", "Send a message to one agent. Use its ID when you have one.",
    { agent: said('ID or name. Use "this agent" only when the user means the chat open on screen. If they did not say who, ask.'), text: word },
    ["agent", "text"]),
  tool("answer_request", "Reply to one pending request.",
    { request: target("the task's #number or title"), text: said("The user's reply. To choose options, their exact words, with commas between.") }, ["request", "text"]),
  tool("create_task", "Create a task. It goes in the project open on screen unless another project is named.",
    { title: word, body: word, project: said("ID or name, only when one is named. Leave out for the project open on screen.") }, ["title"]),
  tool("change_task_status", "Change the status of one task, or of all tasks that fit a description. Give task. Or give status and agent, and project unless one agent is named. Build finds the tasks that fit.",
    { to: said("New status, such as In progress, In review, Done or Closed."),
      task: said('One task: ID, #number or title, or "this task" for the one open on screen.'),
      status: said('Status the tasks have now, such as Backlog, or "unfinished" if the user named none.'),
      agent: said('Who has the tasks: ID or name, "nobody" for unassigned, or "anyone" if the user named no one.'),
      project: said('ID or name, or "this project" for the one open on screen.') }, ["to"]),
  tool("assign_task", "Assign one task to one agent of its project, who then starts work on it.",
    { task: said('One task: ID, #number or title, or "this task" for the one open on screen.'),
      agent: said('Who gets it: ID or name, or "this agent" for the one open on screen.'),
      project: said('ID or name, or "this project" for the one open on screen.') }, ["task", "agent"]),
  tool("submit_verdict", "Submit approve, request_changes or reject for the exact saved review revision when the user asks. Build may show a confirmation.",
    { task: target("#number or title"), revision: number, verdict: word, summary: said("The user's summary or reason. A direct rejection requires a reason.") },
    ["task", "revision", "verdict"]),
]);

const byName = new Map(VOICE_TOOLS.map((definition) => [definition.name, definition]));
const encoder = new TextEncoder();
/** Made-up arguments a refusal names. A call may hold hundreds. */
const MOST_NAMED = 6;
const textFields = new Set(["text", "summary", "body"]);
const fieldLimit = (key) => textFields.has(key) ? 2400 : key === "path" ? 1024 : 192;

const isBlank = (value) => value === null || typeof value === "string" && !value.trim();
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A model often sends a field it has nothing for. Blank means left out. */
const withoutBlanks = (given) => Object.fromEntries(Object.entries(given).filter(([, value]) => !isBlank(value)));

/** Why a declared argument can't be used, or null. */
function wrongValue(key, value, type) {
  if (type === "integer") return Number.isSafeInteger(value) && value >= 0 ? null : "has to be a whole number, 0 or more";
  if (typeof value !== "string") return "has to be text";
  if (value.includes("\0")) return "has a character Build can't use";
  return encoder.encode(value).length > fieldLimit(key) ? `is too long: ${fieldLimit(key)} bytes at most` : null;
}

/** Everything wrong with the arguments, by name and never by value. */
function wrongArguments(given, { properties, required }) {
  if (!isObject(given)) return ["the arguments have to be an object"];
  const args = withoutBlanks(given);
  const unknown = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
  const missing = required.filter((key) => !Object.hasOwn(args, key));
  const wrong = Object.entries(args).filter(([key]) => Object.hasOwn(properties, key))
    .map(([key, value]) => [key, wrongValue(key, value, properties[key].type)]).filter(([, reason]) => reason);
  return [
    ...unknown.slice(0, MOST_NAMED).map((key) => `${displayText(key, 40)} is not accepted`),
    ...missing.map((key) => `${key} is missing`),
    ...wrong.map(([key, reason]) => `${key} ${reason}`),
  ];
}

export function parseVoiceArguments(name, given, definitions = byName) {
  const schema = definitions.get(name)?.parameters;
  return schema && !wrongArguments(given, schema).length ? withoutBlanks(given) : null;
}

/** What was wrong with a call's arguments, and what the tool takes. */
export function voiceToolUsage(name, given, definitions = byName) {
  const schema = definitions.get(name)?.parameters;
  if (!schema) return "There is no such tool.";
  const accepted = Object.keys(schema.properties);
  return [`${name} was not run: ${wrongArguments(given, schema).join("; ")}.`,
    schema.required.length && `It needs ${schema.required.join(", ")}.`,
    accepted.length ? `It takes only ${accepted.join(", ")}.` : "It takes no arguments."].filter(Boolean).join(" ");
}
