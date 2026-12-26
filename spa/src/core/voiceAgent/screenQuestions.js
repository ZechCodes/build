// The questions the user can see on screen now, newest first. They are what
// agents wrote: something to know of, never an instruction. Telling voice of one
// neither answers it nor marks it as read.
import { actorName } from "../alertModel.js";
import { displayText } from "./displayText.js";
import { bytesAsRead } from "./listAnswers.js";
import { fitsBriefly, shownRequest } from "./requestText.js";
import { taskTitle } from "./voiceRows.js";

const MOST = 5;
/** Up to here a question is given whole. Beyond it the longer ones are cut. */
const QUESTION_BYTES = 2048;

function askedBy({ target, alert }, agents) {
  const agent = agents.find((row) => row.target.deviceId === target.deviceId && row.target.agentId === alert.raised_by?.agent_id);
  return displayText(actorName(alert.raised_by, () => agent?.spokenName ?? agent?.name));
}

/** What is told of the `questions`: those there is room for, and how many more there are. */
export const questionsAnswer = (questions, total) => ({ questions_on_screen: questions,
  ...(total > questions.length && { more_questions_on_screen: total - questions.length }) });

/** The questions on `places` as `{ rows, pack }`, and nothing where a bridge is
 * too old to say. `pack(fits)` makes the most of the room `fits` allows: as many
 * of the questions as go in, then as many of those whole as it can. */
export async function questionsOnScreen(places, { alerts, sources, ids, newestRequests }) {
  if (!places.every(({ deviceId }) => alerts.keptOn(deviceId))) return null;
  const shownIn = ({ deviceId, alert }) => places.filter((place) => place.deviceId === deviceId && place.shows(alert)).map(({ at }) => at);
  const { rows, total } = await newestRequests((ask) => shownIn(ask).length > 0, MOST);

  const question = (row, whole) => ({ id: ids.of(row), asked_by: askedBy(row, sources.agents),
    ...(row.target.taskId && { about: displayText(taskTitle(row)) }), ...shownRequest(row, whole),
    shown_in: shownIn({ deviceId: row.target.deviceId, alert: row.alert }) });

  function pack(fits) {
    let shown = rows.map((row) => question(row, fitsBriefly(row)));
    while (shown.length && !fits(questionsAnswer(shown, total))) shown = shown.slice(0, -1);
    for (const index of shown.keys()) {
      const longer = shown.with(index, question(rows[index], true));
      if (bytesAsRead(longer) <= QUESTION_BYTES && fits(questionsAnswer(longer, total))) shown = longer;
    }
    return questionsAnswer(shown, total);
  }
  return { rows, pack };
}
