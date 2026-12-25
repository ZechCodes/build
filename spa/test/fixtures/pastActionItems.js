// Every kind of row a folded group of past actions can hold (#630), as one
// conversation. The browser test measures it and the unit tests read it.
//
// `pastActionItems` runs inside the page as well as in Node, so everything it
// needs is inside it.

export function pastActionItems(now) {
  const LONG = "and then it kept going, well past the end of any phone, so that the row has something to cut off";
  const MINUTE = 60_000;
  const ages = [2 * 86_400_000, 26 * 60 * MINUTE, 3 * 60 * MINUTE, 95 * MINUTE, 59 * MINUTE, 24 * MINUTE, 4 * MINUTE, 0];
  let sequence = 0;
  const stamp = () => new Date(now - ages[Math.min(ages.length - 1, Math.floor(sequence / 7))]).toISOString();
  const next = () => ({ sequence: (sequence += 1), created_at: stamp() });
  const message = (data) => ({ type: "message", data: { ...next(), role: "agent", ...data } });
  const event = (kind, summary, data = {}) => ({ type: "event", data: { ...next(), event: kind, summary, ...data } });
  const task = (number, title = `Render pending messages ${LONG}`) => ({ task_id: `task-${number}`, number, title });
  const agent = (id, name, extra = {}) => ({
    kind: "agent", agent_id: id,
    identity: { agent_id: id, name, ordinal: 1, provider: "claude_adk", model: "claude-opus-5-6", workspace_name: "voice-builder", ...extra },
  });
  const builder = agent("agent-voice", "Desktop voice builder");
  const notice = (number, task_notice) => message({ role: "user", from_build: true, body: "", from_task: task(number), task_notice });
  const act = (number, action, detail = {}) => message({ body: "", task_action: { action, ...task(number), ...detail } });
  const build = (body, data = {}) => message({ role: "user", from_build: true, body, ...data });

  const parent = event("tool_use", `Task Review the voice offer ${LONG}\nThe review is finished.`, { outcome: "ok" });
  const under = (kind, summary, data = {}) => event(kind, summary, { parent_sequence: parent.data.sequence, ...data });
  return [
    parent,
    under("reasoning", `The subagent weighed two fixes ${LONG}`),
    under("tool_use", `Read spa/src/core/thread.js ${LONG}`, { outcome: "ok" }),
    under("tool_use", "Bash npm run lint\nexit 1", { outcome: "error" }),
    under("run_failed", `The subagent ran out of turns ${LONG}`),
    event("narration", `The tests are green, so I am opening the review ${LONG}`),
    event("reasoning", "Two callers still read the old field."),
    event("tool_use", `Bash cd spa && npx vitest run test/thread.test.js ${LONG}`, { outcome: "ok" }),
    event("tool_use", "Bash npm run build\nexit 1", { outcome: "error" }),
    event("tool_use", "Bash sleep 1", { outcome: "unanswered" }),
    event("tool_use", ""),
    event("tool_result", "1 file changed"),
    event("task_update", "Background suite finished"),
    event("compaction", "Conversation compacted"),
    event("blocked", `Waiting for the merge gate ${LONG}`),
    event("run_failed", "The run ended early."),
    event("idle_unreported", ""),
    event("review_blocked", "The review needs another look."),
    event("done", "All of it."),
    event("revision_created", "", { revision_id: "rev-01MAPVEGVY95C8NXD5161H1J5A-rev-01MAPVEGVY95C8NXD5161H1J5A" }),
    event("committed", "Shared row builder", { links: [{ kind: "commit", sha: "2e9038d2e2de4b1c" }] }),
    event("a_kind_from_a_later_bridge", "Something new"),
    notice(1944, { action: "commented", comment_id: "tc-1944", actor: builder }),
    notice(1974, { action: "moved", to: "in_review", actor: builder }),
    notice(1975, { action: "assigned", actor: { kind: "user" }, assignee: { kind: "agent", agent_id: "agent-voice" }, assignee_identity: builder.identity }),
    notice(1976, { action: "closed", actor: { kind: "user" } }),
    message({ role: "user", from_build: true, from_task: task(1977),
      body: "Agent @agent:agent-voice failed while handling #1977: the provider stopped answering" }),
    message({ role: "user", from_task: task(1978), operation_id: "task-dependency-notice-te-1-agent-1",
      body: `Task #1978 — Render (task-1978) is unblocked.` }),
    message({ role: "user", from_task: task(1979), operation_id: "task-dependency-notice-te-2-agent-1",
      body: `Task #1979 — Render (task-1979) could not be delivered: agent missing.` }),
    message({ role: "user", from_task: task(1980), operation_id: "review-verdict:tc-1980:2",
      body: "Review #1980, revision 2: request_changes. Verdict comment: tc-1980." }),
    act(1974, "commented_on", { comment_id: "tc-1974" }),
    act(1981, "created"),
    act(1982, "moved", { to: "in_progress" }),
    act(1983, "assigned", { assignee: builder }),
    build(`Voice offer fixer posted in its thread, where the user has turned messages off, so this comes to you as its owner:\n\nThe offer now survives a reload ${LONG}\n\nTell the user only if they need it. Nobody needs a reply.`),
    build("Voice offer fixer is blocked, and this comes to you as its owner:\n\nThe relay refuses the token.\n\nUnblock it with message_agent if you can. If only the user can, raise an ask in your own thread."),
    build("Voice offer fixer asks on #1984 Voice offer, which is muted: Ship it today?. You hold this ask (al-1). If the user already gave you an answer that covers it, call answer_alert.", { from_task: task(1984) }),
    build("Agent assigned to #1952 unexpectedly went idle\n\n#1952 Voice offer (In progress) — it ended its turn.\n\nDecide what happens next."),
    build("Task #1953 is blocking other work and has no assigned agent\n\n#1953 Relay token (Backlog) — nobody holds it."),
    build("Build restarted at 2026-12-14T20:09:27Z (bridge 0.2.0) and brought your session back. This message is from Build, not from the user.\n\nCarry on."),
    build("You reported Complete, but 2 Build tasks assigned to you are still open. This message is from Build.\n\n- #38 One (In progress)\n- #34 Two (In review)"),
    build("3 workspaces have had no activity for 24 hours or more. This is Build's daily list.\n\n- one\n- two\n- three"),
    build(`A notice from a later bridge that nobody has worded yet ${LONG}. Then its instructions.`),
    build("Short notice"),
  ];
}
