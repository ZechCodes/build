import { httpFailure } from "../httpEndpoint.js";
import { plainVoiceProtocol } from "../peerVoiceCodec.js";
import { createPeerVoiceLine } from "../peerVoiceLine.js";
import { supportedVoice, voicePeerSupport } from "./descriptor.js";
import { openPeerVoice } from "./peerVoice.js";
import { voiceSelectionFields } from "./serviceIdentity.js";
import { createSoleVoice } from "./soleVoice.js";

/**
 * Voice for a session whose peer connection carries it: what `httpSession`
 * offers for an HTTPS Opening, over the peer's own voice channel.
 *
 * It ends with anything that could put a different bridge process or peer
 * behind the channel. The app and terminal channels never learn of it.
 */
export function createSessionVoice({ codec, deviceId, sessionId, bridgeEpoch }) {
  const sole = createSoleVoice();
  let accepted = null;
  let payloadProtocol;
  let link = null;
  let line = null;

  const available = () => link && !link.recovery.snapshot().recovering && (line?.usable() ?? true);
  const voiceSupport = () => (accepted && available() ? accepted : null);
  /** The bridge offered voice on this peer, and only another path brings it back. */
  const voiceNeedsReconnect = () => Boolean(accepted && link && !available());

  return {
    active: sole.active,
    voiceSupport,
    voiceOffered: () => accepted,
    voiceNeedsReconnect,
    async openVoice(options) {
      if (voiceNeedsReconnect()) throw new Error("voice_reconnect");
      const support = voiceSupport();
      if (!support) throw httpFailure("voice_unavailable");
      const selection = voiceSelectionFields(options.selection, support, options.localDebug);
      return sole.open(options, (session) => {
        line ??= createPeerVoiceLine({ channel: link.voiceChannel(), codec });
        return openPeerVoice({
          line, deviceId, sessionId, bridgeEpoch: bridgeEpoch.current()?.bridge_epoch,
          signal: session.signal, isCurrent: session.isCurrent, selection, payloadProtocol,
          ...supportedVoice(support, session),
          voiceMode: session.voiceMode,
          onAudio: session.onAudio, onCut: session.onCut, onEnd: session.onEnd,
          onVoiceTurn: session.onVoiceTurn, onInputLoss: session.onInputLoss,
          onToolCall: session.onToolCall, onToolRetired: session.onToolRetired,
          onIgnored: session.onIgnored, onSpeechResumed: session.onSpeechResumed, onSpeechMissed: session.onSpeechMissed,
          onResultsTooLong: session.onResultsTooLong,
        });
      });
    },
    /** Take the peer link this session rides. */
    carry(carrying) {
      link = carrying;
      link.recovery.subscribe(({ recovering }) => { if (recovering) sole.retire(); });
    },
    greeted(greeting) {
      sole.retire();
      accepted = voicePeerSupport(greeting);
      payloadProtocol = plainVoiceProtocol(greeting?.voice_datachannel);
    },
    /** The session ended. */
    end() {
      sole.retire();
      accepted = null;
    },
  };
}
