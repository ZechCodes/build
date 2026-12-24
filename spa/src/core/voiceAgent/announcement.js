/** Plain facts after a fixed instruction. Anything phrased as if to the user is
 * answered by the model instead of read out. */
export const readAloud = (text) => `Read this sentence aloud exactly as written: ${text}`;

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
    setTalking(value) { talking = value; },
    mustStop: (turn) => isAnnouncement(turn) && talking,
  };
}
