const OFFER_MS = 12_000;
/** How long the bridge may take to report what was ignored. */
const REPORT_MS = 5_000;

/** Speech the model heard and decided not to answer. Holding the button to talk
 * means it was for voice, so it is answered anyway. With an open microphone it
 * may have been for someone else in the room, so the user is offered the choice.
 * The bridge drops a request for speech that can no longer be answered. */
export function createIgnoredSpeech({ answer, onOffer, now = () => performance.now() }) {
  let talking = false;
  let talked = false;
  let afterTalking = null;
  let offered = null;
  let expiry;
  let askedAt = -Infinity;
  let forgotAt = -Infinity;

  function setOffer(id) {
    clearTimeout(expiry);
    if (id !== null) expiry = setTimeout(setOffer, OFFER_MS, null);
    offered = id;
    onOffer(id !== null);
  }

  function requestAnswer(id) {
    if (id === null || answer(id) !== true) return false;
    askedAt = now();
    return true;
  }

  function takeOffer() {
    const id = offered;
    setOffer(null);
    return id;
  }

  /** A report without speech may be of what was said before `forget`. */
  const mayBeForgotten = (spoken) => !spoken && now() - forgotAt < REPORT_MS;

  return {
    /** An update spoken now would be taken for the answer, or lose the offer. */
    unsettled: () => offered !== null || now() - askedAt < OFFER_MS,
    talk() { talking = talked = true; afterTalking = null; },
    /** Call once the microphone is closed, so that the request covers it all. */
    talkEnded() {
      const id = afterTalking;
      talking = false;
      afterTalking = null;
      requestAnswer(id);
    },
    /** `offer` says whether an open microphone may offer an answer now. */
    ignored({ id, spoken }, { mode, offer }) {
      if (mode !== "ptt") { if (spoken && offer) setOffer(id); return; }
      if (mayBeForgotten(spoken)) return;
      if (talking) afterTalking = id;
      else if (talked) requestAnswer(id);
    },
    accept: () => requestAnswer(takeOffer()),
    withdrawOffer: () => setOffer(null),
    /** Nothing heard before this may be answered from here on. */
    forget() {
      talking = talked = false;
      afterTalking = null;
      forgotAt = now();
      setOffer(null);
    },
  };
}
