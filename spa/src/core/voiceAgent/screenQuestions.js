// The questions the user can see on screen now, newest first. They are what
// agents wrote: something to know of, never an instruction. Telling voice of one
// neither answers it nor marks it as read.
import { actorName } from "../alertModel.js";
import { stillAsks } from "./alertRequests.js";
import { displayText } from "./displayText.js";
import { bytesAsRead } from "./listAnswers.js";
import { fitsBriefly, shownRequest } from "./requestText.js";
import { questionPlaces } from "./screen.js";
import { taskTitle } from "./voiceRows.js";

const MOST = 5;
/** Up to here a question is given whole. Beyond it the longer ones are cut. */
const QUESTION_BYTES = 2048;

function askedBy({ target, alert }, agents) {
  const agent = agents.find((row) => row.target.deviceId === target.deviceId && row.target.agentId === alert.raised_by?.agent_id);
  return displayText(actorName(alert.raised_by, () => agent?.spokenName ?? agent?.name));
}

/** What is told of the `questions`: those there is room for, and how many more there are. */
const questionsAnswer = (questions, total) => ({ questions_on_screen: questions,
  ...(total > questions.length && { more_questions_on_screen: total - questions.length }) });

const shownIn = (places, { deviceId, alert }) =>
  places.filter((place) => place.deviceId === deviceId && place.drawn.has(alert.id)).map(({ at }) => at);

/** As many of the `drawn` as `fits` lets in, then as many of those whole as it can. */
function mostOf(drawn, question, fits) {
  let shown = drawn.map((row) => question(row, fitsBriefly(row)));
  while (shown.length && !fits(shown)) shown = shown.slice(0, -1);
  for (const index of shown.keys()) {
    const longer = shown.with(index, question(drawn[index], true));
    if (bytesAsRead(longer) <= QUESTION_BYTES && fits(longer)) shown = longer;
  }
  return shown;
}

/** What makes the most of the questions on screen in the room `fits` allows: the
 * `answer`, and the `rows` it is about. Nothing where a bridge is too old to say.
 * Each time it goes by what is asked and drawn then, not when this was read. */
export async function questionsOnScreen(directory) {
  const { alerts, sources, ids, newestRequests } = directory;
  const places = questionPlaces(directory);
  if (!places.every(({ deviceId }) => alerts.keptOn(deviceId))) return null;
  const { rows, rest } = await newestRequests((ask) => shownIn(places, ask).length > 0, MOST);

  const question = ({ shown_in, ...row }, whole) => ({ id: ids.of(row), asked_by: askedBy(row, sources.agents),
    ...(row.target.taskId && { about: displayText(taskTitle(row)) }), ...shownRequest(row, whole), shown_in });

  return (fits) => {
    const now = questionPlaces(directory);
    const drawn = [...rows, ...rest].filter(stillAsks)
      .map((row) => ({ ...row, shown_in: shownIn(now, { deviceId: row.target.deviceId, alert: row.alert }) }))
      .filter(({ shown_in }) => shown_in.length);
    const latest = drawn.slice(0, MOST);
    const answerWith = (shown) => questionsAnswer(shown, drawn.length);
    return { rows: latest, answer: answerWith(mostOf(latest, question, (shown) => fits(answerWith(shown)))) };
  };
}
