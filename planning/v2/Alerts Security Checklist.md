# Alerts security checklist

Scope: passing an alert up towards the user (#579): the `surface_alert` tool, the
`surfaced` list on an alert, and how the app shows it. The rest of alerts is held to
the [contract](<Alerts and Levels Contract.md>) and its tested cases.

**Scoped score: 100/100** (ten points each).

| # | Control | Evidence |
|---|---|---|
| 1 | Only the agent holding an alert can pass it up. The caller is the agent whose MCP session made the call, never an argument. | `only_the_agent_holding_it_can_pass_it_up`, `an_agent_cannot_pass_up_what_it_does_not_hold` |
| 2 | Having passed it up, an agent has no power over it: it can no longer answer or clear it. | `once_passed_up_its_old_holder_cannot_answer_it` |
| 3 | It moves only towards the user, never back to who asked or who passed it up, so two agents cannot loop it. | `surfacing` cases in `rules.json` |
| 4 | Passing it up cannot change the question. `id`, `source`, `raised_by`, `text` and `options` stay, so an agent cannot put words in another's mouth. | `it_stays_the_same_alert_where_it_was_raised` |
| 5 | A note is one line of at most 200 characters, shown under its writer's name, apart from the question, and drawn as text. An agent reads it quoted and escaped, named as that agent's note and not the user's answer, so it cannot pass for Build's words. | `a_long_note_is_refused_and_nothing_moves`, `an_agent_handed_a_passed_up_ask_reads_who_passed_it_and_their_words`, `a_note_cannot_pass_for_builds_own_words`; `alertPanel.test.js` "shows each note under the question in its agent's name, as text" |
| 6 | The holder, `surfaced` and the notices commit together. A failed write moves nothing. | `a_failed_write_leaves_it_with_its_holder`, `it_survives_a_restart_and_is_not_routed_again` |
| 7 | A retry, or a race with an ending, has one result and tells nobody twice. | `passing_it_up_twice_changes_nothing_more`, `an_alert_that_ended_first_is_given_back_as_it_stands` |
| 8 | The answer reaches the agent that asked and the agents that passed it up, once each, and nobody else. Trying to answer, clear or pass up an ended alert gives its content only to an agent that raised it, passed it up or held it when it ended; any other is told it is unknown. A removed agent is told nothing. | `an_answer_goes_to_the_raiser_and_once_to_each_that_passed_it_up`, `an_agent_removed_after_passing_it_up_is_told_nothing_and_nothing_fails`, `an_ended_alert_is_given_back_only_to_an_agent_that_had_to_do_with_it`, `an_ended_alert_reads_as_unknown_to_an_agent_it_never_concerned` |
| 9 | An alert an agent holds stays hidden from the user, and one passed up stays at its source. Parent tasks show the same alert. The muted source's level does not change. | `alertPanel.test.js`, `alertBubbles.test.js`, `inboxGroups.test.js`, `watchedTaskRows.test.js`, `alertInboxRowsLayout.test.js` |
| 10 | The tool takes only the fields it names. Apps have no call that passes an alert up, and one that does not know `surfaced` still shows and answers the alert. | `alert_tools.rs` tests; `fixtures/api/v1/alerts.list.json` |
