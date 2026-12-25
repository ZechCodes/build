// The one line each of Build's own notices reads as (#630). Every body here is
// the text of a template in bridge/templates/messages.

import { describe, expect, it } from "vitest";
import { buildNoticeLine } from "../src/core/buildNoticeLine.js";

const reading = { agentLabels: { "agent-voice": "voice-builder · Desktop voice builder" } };
const line = (body, data = {}) => buildNoticeLine({ body, ...data }, reading);

describe("the line for each of Build's notices", () => {
  it.each([
    ["Voice offer fixer posted in its thread, where the user has turned messages off, so this comes to you as its owner:\n\n**The offer** now survives.\n\nTell the user only if they need it. Nobody needs a reply.",
      "Voice offer fixer: The offer now survives.", "message"],
    ["Voice offer fixer is blocked, and this comes to you as its owner:\n\nThe relay refuses the token.\n\nUnblock it with message_agent if you can. If only the user can, raise an ask in your own thread.",
      "Voice offer fixer is blocked: The relay refuses the token.", "blocked"],
    ["Voice offer fixer asks on #1984 Voice offer, which is muted: Ship it today?. You hold this ask (al-1). If the user already gave you an answer that covers it, call answer_alert.",
      "Voice offer fixer asks on #1984: Ship it today?", "alert"],
    ["Voice offer fixer asks on its thread, which is muted: Ship it today?. You hold this ask (al-1). More.",
      "Voice offer fixer asks: Ship it today?", "alert"],
    ["Voice offer fixer reports on #1984 Voice offer, which is muted: It shipped.. You hold this update (al-1). If the user needs it, pass it up.",
      "Voice offer fixer on #1984: It shipped.", "alert"],
    ["Your ask on #1984 Voice offer was answered by the user.\n\nAsk: Ship it today?\n\nAnswer: Yes, today.",
      "You answered on #1984: Yes, today.", "alert"],
    ["Voice offer fixer's ask on your thread was answered by the Build project's agent.\n\nAsk: Ship?\n\nAnswer: Yes.",
      "The Build project's agent answered Voice offer fixer: Yes.", "alert"],
    ["Your ask on #1984 Voice offer was dismissed by the user without an answer: Ship it today?",
      "You dismissed an ask on #1984: Ship it today?", "alert"],
    ["Voice offer fixer's ask on #1984 Voice offer was dismissed by the user: Ship it today?",
      "You dismissed Voice offer fixer's ask on #1984: Ship it today?", "alert"],
    ["No longer with you: al-1 “Ship it?”. Do not answer or clear these. If you raised one, take it back.",
      "No longer held: al-1 “Ship it?”", "alert"],
    ["Over, after you passed them up: al-1 “Ship it?”. You have nothing to relay.", "Over: al-1 “Ship it?”", "alert"],
    ["You still hold: al-1 “Ship it?”. Answer the ones this settles.", "Still held: al-1 “Ship it?”", "alert"],
    ["Voice offer fixer is no longer here, so this comes to you as its owner.", "Voice offer fixer is no longer here", "message"],
    ["Agent assigned to #1952 unexpectedly went idle\n\n#1952 Voice offer", "#1952's agent went idle", "idle"],
    ["Author of review #1952 unexpectedly went idle\n\nMore", "Review #1952's author went idle", "idle"],
    ["Agent assigned to #1952 is unavailable\n\nMore", "#1952's agent is unavailable", "idle"],
    ["Author of review #1952 is unavailable\n\nMore", "Review #1952's author is unavailable", "idle"],
    ["In progress task #1953 has no assigned agent\n\nMore", "#1953 has no agent", "idle"],
    ["Task #1953 is blocking other work and has no assigned agent\n\nMore", "#1953 blocks other work and has no agent", "idle"],
    ["Approved review #1953 is waiting to be merged\n\nMore", "Review #1953 is ready to merge", "review"],
    ["Agent @agent:agent-voice failed: the provider stopped answering", "Desktop voice builder failed: the provider stopped answering", "failed"],
    ["Agent @agent:agent-voice failed while handling #12: no answer", "Desktop voice builder failed on #12: no answer", "failed"],
    ["Your last turn failed with this provider error: overloaded. Please continue your assigned work from the preserved context.",
      "Retrying after a provider error: overloaded", "retry"],
    ["Retrying Claude Code after its reported usage limit. Your last turn stopped (“limit”), so it did not finish.",
      "Retrying Claude Code after its usage limit", "retry"],
    ["You reported Complete, but 4 Build tasks assigned to you are still open. This message is from Build.\n\n- #38 One\n- #34 Two\n- #33 Three\n- #31 Four",
      "4 tasks still open: #38, #34, #33 and 1 more", "held"],
    ["You reported Complete, but 1 Build task assigned to you is still open. More.\n\n- #38 One", "1 task still open: #38", "held"],
    ["2 stalled tasks — #38 One\n\nMore", "2 stalled tasks: #38 One", "idle"],
    ["3 workspaces have had no activity for 24 hours or more. This is Build's daily list.\n\n- one", "3 workspaces quiet for 24+ hours", "workspace"],
    ["1 workspace has had no activity for 24 hours or more. This is Build's daily list.\n\n- one", "1 workspace quiet for 24+ hours", "workspace"],
    ["Revision 3 is ready. Read the full current revision (snapshot s) with get_review/read_review before posting your verdict on task #12.",
      "Revision 3 of #12 is ready", "review"],
    ["Revision 3 is ready; read since from revision 2.", "Revision 3 is ready", "review"],
    ["Revision 3 couldn’t be sent to Astra: offline", "Revision 3 couldn’t be sent to Astra: offline", "failed"],
    ["Review #12, revision 3: request_changes. Verdict comment: tc-1.\n\nMore", "Changes requested on #12", "review"],
    ["Review #12, revision 3: approve. Verdict comment: tc-1.\n\nMore", "#12 approved", "review"],
    ["SUPERSEDED. CURRENT STATUS: approved; CURRENT REVISION: 4.\nThis older verdict is reference only.", "Older verdict replaced by revision 4", "review"],
    ["Nobody received the verdict on revision 3 (comment tc-1): the author is gone and this workspace has no current agent. Add an agent.",
      "Nobody received the verdict on revision 3", "failed"],
    ["All required sub-tasks of #12 are done — move it on when it is.", "#12's sub-tasks are done", "task"],
    ["Voice offer fixer assigned you Build task #12 — Voice offer", "Voice offer fixer assigned #12: Voice offer", "task"],
    ["New comment tc-1 on #12 from the user — read_comment for their message.", "You commented on #12", "comment"],
    ["The user commented tc-1 on #12; it is for Astra, not you. Read it only if you need it; do not answer it.", "You commented on #12", "comment"],
    ["Prerequisites closed without Done:\n- #7 — One (task_id: t-7)\n- #8 — Two (task_id: t-8)\n\nRead each listed task", "Closed without Done: #7, #8", "task"],
    ["Prerequisite edges were removed: #7 — One (t-7), #8 — Two (t-8). Removing an edge does not mark its task Done.", "Prerequisites removed: #7, #8", "task"],
    ["Task #12 — Voice offer (t-12) is unblocked. This is informational.", "#12 unblocked", "task"],
    ["Task #12 — Voice offer (t-12) has no unresolved prerequisites. Decide who should take it.", "#12 unblocked", "task"],
    ["Task #12 — Voice offer (t-12), which you hold and stopped on its prerequisites, has none unresolved now. Pick it up again.", "#12 unblocked", "task"],
    ["Task #12 — Voice offer (t-12) is blocked again by prerequisites #7. This is informational.", "#12 blocked", "blocked"],
    ["Task #12 — Voice offer (t-12) could not be delivered: agent missing. Read the task.", "#12 couldn’t be delivered", "failed"],
    ["This workspace needs a name. Call set_workspace_name now with 2-4 words.", "This workspace needs a name", "workspace"],
    ["A webhook for this agent arrived and its pinned handler script turned it into the message between the two fence lines below. More.", "A webhook arrived", "webhook"],
  ])("%s", (body, text, kind) => {
    expect(line(body)).toEqual({ text, kind });
  });

  it("reads a restart by the clock", () => {
    const { text, kind } = line("Build restarted at 2026-12-14T20:09:27Z (bridge 0.2.0) and brought your session back. More.");
    expect(text).toMatch(/^Build restarted at \d+:\d\d [ap]m$/i);
    expect(kind).toBe("restart");
    expect(line("Build restarted at some point").text).toBe("Build restarted");
  });

  it("falls back to the first sentence, and to a line of its own for nothing", () => {
    expect(line("Something new happened. Then its instructions.")).toEqual({ text: "Something new happened.", kind: "notice" });
    expect(line("").text).toBe("Build sent a notice");
  });

  it("leads with the task a notice is about when its words leave it out", () => {
    expect(line("Something new happened. More.", { from_task: { number: 12 } }).text).toBe("#12: Something new happened.");
    expect(line("#12 has news. More.", { from_task: { number: 12 } }).text).toBe("#12 has news.");
  });
});
