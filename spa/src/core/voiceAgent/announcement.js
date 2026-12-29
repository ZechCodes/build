/** Plain facts after a fixed instruction. Anything phrased as if to the user is
 * answered by the model instead of read out. */
const INSTRUCTION = "Read this sentence aloud exactly as written: ";
export const readAloud = (text) => INSTRUCTION + text;
export const announcementText = (text) => text.startsWith(INSTRUCTION) ? text.slice(INSTRUCTION.length) : text;

/** Follows the one reply that speaks an update, so talking can stop it without
 * ever stopping the answer to what the user says. */
export function createAnnouncement() {
  let after = null;
  let spokenTurn = null;
  let talking = false;

  const isAnnouncement = (turn) => {
    if (after !== null && turn > after) {
      spokenTurn = turn;
      after = null;
    }
    return turn === spokenTurn;
  };

  return {
    requested(lastTurn) { after = lastTurn; },
    userTurn() { after = null; },
    setTalking(value) { talking = value; },
    mustStop: (turn) => isAnnouncement(turn) && talking,
  };
}
