# Inbox wire facts (3.56.0, `inbox.messageFacts`)

Additive, cached facts for the Inbox (#1610, bridge part #1611). Every field
is optional: absent means unknown or not applicable, never zero. Clients gate
on the `inbox.messageFacts` capability; an older bridge omits all three.

## Agent digests (`agent.list` rows and every other agent digest)

| field | type | meaning |
| --- | --- | --- |
| `last_message_at` | RFC 3339 string | `created_at` of the agent's newest sent message: a user message or an agent reply, including messages between agents. Build notices (`from_build`) never count. |
| `ended_at` | RFC 3339 string | Present only while the chat is done: the newest sent message is an agent reply whose reported outcome is Complete, and the agent is not working (no open turn or background work). Equals that reply's `created_at`. A newer message or a working turn clears it (resume). |

A stopped process alone does not set `ended_at`, and `state` is unchanged:
the bridge never reports `state: "ended"` for this. Blocked and other
outcomes do not end a chat.

At load, the bridge compares the latest retained sent message with the
summary in `conversation_retention` by sequence. Pruning writes only the
sequence, timestamp and completion flag for the latest sent message in the
deleted history. The summary survives restarts and resets with its conversation.
Messages pruned before this upgrade cannot be recovered from the summary.
The inbox reads these facts from the cached roster without fetching history.

## Task summaries (`tasks.list` rows and summary pushes)

| field | type | meaning |
| --- | --- | --- |
| `last_comment_at` | RFC 3339 string | `created_at` of the task's newest comment, on every task (watched or not). Absent with no comments; removed again when the last comment is deleted. |

Ordered by the stored `created_at` string (then comment id), as the existing
comment index is. Materialised in the summary card, so boot rebuilds the
projection once (the SQL fingerprint changed).

## Already on the wire

- `done_at` on task summaries (watched and unwatched).
- Watched finished tasks: `tasks.list` returns them; the SPA filters them.
- Unread counts on digests and task summaries.
