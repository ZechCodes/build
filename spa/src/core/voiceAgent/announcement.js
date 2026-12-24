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
