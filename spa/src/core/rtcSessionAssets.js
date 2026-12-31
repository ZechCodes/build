import { createRtcAssetClient } from "./rtcAssetClient.js";
import { assetFailure } from "./rtcAssetDownload.js";
import { assetBinding, createAssetWire } from "./rtcAssetWire.js";

/** Follow a session's accepted greeting and its specific app carrier. An
 * unadopted candidate can receive hello without enabling the asset channel. */
export function createRtcSessionAssets({ transport, sessionKeyB64 }) {
  let app;
  let binding;
  let client;
  const end = () => {
    client?.close(assetFailure("scope_ended"));
    client = null;
    binding = null;
  };
  const dial = (token) => {
    const native = app.assetChannel();
    if (native.readyState === "closed") return;
    const wire = createAssetWire({ binding: token, client: true,
      seal: (bytes) => transport.sealSessionBytes({ sessionKeyB64, bytes }),
      open: (bytes) => transport.openSessionBytes({ sessionKeyB64, bytes }),
    });
    client = createRtcAssetClient(native, wire);
  };
  return {
    get assets() { return client?.assets ?? null; },
    carry(next) {
      if (next !== app) end();
      app = next;
    },
    greeted(greeting) {
      const offer = greeting?.asset_datachannel;
      if (offer?.version !== 1 || !assetBinding(offer.binding) || !app?.assetChannel) return end();
      if (binding === offer.binding) return;
      end();
      binding = offer.binding;
      try { dial(binding); } catch { client = null; }
    },
    end,
  };
}
