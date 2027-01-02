import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { python } from "../testing/python.mjs";

import {
  buildCloseFrame,
  createSessionInit,
  decryptEnvelope,
  encryptFrame,
  fingerprintIdentityKey,
  generateIdentityKeypair,
  generateSessionKey,
  importPinnedIdentityKey,
  openSessionAccept,
  openSessionBytes,
  ready,
  sealSessionBytes,
  verifySignedTransportKey
} from "../src/index.js";

test("verified-device helpers round-trip", async () => {
  await ready();
  const identity = await generateIdentityKeypair();
  const pinned = await importPinnedIdentityKey(identity.publicKeyB64);
  assert.equal(pinned.publicKeyB64, identity.publicKeyB64);
  assert.equal((await fingerprintIdentityKey(identity.publicKeyB64)).length, 64);
});

test("deterministic fingerprint matches python", async () => {
  await ready();
  const identity = await generateIdentityKeypair();

  const expected = python({
    action: "fingerprint_identity_key",
    identity_public_key_b64: identity.publicKeyB64
  });
  assert.equal(await fingerprintIdentityKey(identity.publicKeyB64), expected.fingerprint);
});

test("js encryption round-trip works", async () => {
  const sessionKeyB64 = await generateSessionKey();
  const envelope = await encryptFrame({
    sessionKeyB64,
    outerFields: { session_id: "sess-1", route_to: "device-1" },
    frameFields: { frame_type: "data", sender: "client", payload: { ok: true } }
  });

  const frame = await decryptEnvelope({ sessionKeyB64, envelope });
  assert.equal(frame.frame_type, "data");
  assert.deepEqual(frame.payload, { ok: true });

  const closeEnvelope = await buildCloseFrame({
    sessionKeyB64,
    sessionId: "sess-1",
    routeTo: "device-1",
    sender: "client"
  });
  const closeFrame = await decryptEnvelope({ sessionKeyB64, envelope: closeEnvelope });
  assert.equal(closeFrame.frame_type, "close");
});

test("cross-language bootstrap and messaging interop", async () => {
  await ready();

  const transportBundle = python({ action: "generate_transport_bundle" });

  await verifySignedTransportKey({
    identityPublicKeyB64: transportBundle.identity_public_key_b64,
    transportPublicKeyB64: transportBundle.transport_public_key_b64,
    signatureB64: transportBundle.signature_b64
  });

  const { sessionKeyB64, sessionInit } = await createSessionInit({
    sessionId: "sess-cross",
    deviceId: "device-cross",
    deviceTransportPublicKeyB64: transportBundle.transport_public_key_b64
  });

  const bootstrap = python({
    action: "open_session_init",
    transport_private_key_b64: transportBundle.transport_private_key_b64,
    session_init: sessionInit
  });
  assert.equal(bootstrap.session_key_b64, sessionKeyB64);

  const sessionAccept = python({
    action: "build_session_accept",
    session_key_b64: sessionKeyB64,
    session_id: "sess-cross",
    route_to: "client-cross"
  });
  const openedAccept = await openSessionAccept({ sessionKeyB64, envelope: sessionAccept });
  assert.equal(openedAccept.sessionId, "sess-cross");

  const clientEnvelope = await encryptFrame({
    sessionKeyB64,
    outerFields: { session_id: "sess-cross", route_to: "device-cross" },
    frameFields: { frame_type: "data", sender: "client", payload: { hello: "python" } }
  });

  const decryptedByPython = python({
    action: "decrypt_envelope",
    session_key_b64: sessionKeyB64,
    envelope: clientEnvelope
  });
  assert.deepEqual(decryptedByPython.payload, { hello: "python" });

  const pythonReply = python({
    action: "encrypt_frame",
    session_key_b64: sessionKeyB64,
    outer_fields: { session_id: "sess-cross", route_to: "client-cross" },
    frame_fields: { frame_type: "data", sender: "device", payload: { hello: "js" } }
  });
  const decryptedByJs = await decryptEnvelope({
    sessionKeyB64,
    envelope: pythonReply
  });
  assert.deepEqual(decryptedByJs.payload, { hello: "js" });
});

test("raw asset packets use the Python session nonce followed by ciphertext", async () => {
  const sessionKeyB64 = await generateSessionKey();
  const envelope = python({
    action: "encrypt_frame", session_key_b64: sessionKeyB64,
    outer_fields: { session_id: "asset", route_to: "client" },
    frame_fields: { frame_type: "data", sender: "device", payload: { asset: true } }
  });
  const nonce = Buffer.from(envelope.nonce, "base64");
  const packet = Buffer.concat([nonce, Buffer.from(envelope.ciphertext, "base64")]);
  const bytes = await openSessionBytes({ sessionKeyB64, bytes: packet });
  const expected = await decryptEnvelope({ sessionKeyB64, envelope });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), expected);

  const sealed = Buffer.from(await sealSessionBytes({ sessionKeyB64, bytes }));
  const encode = data => data.toString("base64").replace(/=+$/, "");
  assert.deepEqual(python({
    action: "decrypt_envelope", session_key_b64: sessionKeyB64,
    envelope: { ...envelope, nonce: encode(sealed.subarray(0, nonce.length)),
      ciphertext: encode(sealed.subarray(nonce.length)) }
  }), expected);
});

test("only a sealed boolean advertises TURN renewal", async () => {
  const sodium = createRequire(import.meta.url)("libsodium-wrappers");
  await sodium.ready;
  const sessionKeyB64 = await generateSessionKey();
  const variant = sodium.base64_variants.ORIGINAL_NO_PADDING;
  const key = sodium.from_base64(sessionKeyB64, variant);
  const sessionId = "session";
  for (const turn_renewal of [undefined, "true", false, true]) {
    const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    const payload = JSON.stringify({ session_id: sessionId, turn_renewal });
    const envelope = {
      version: 1, session_id: sessionId, route_to: "client", turn_renewal: true,
      nonce: sodium.to_base64(nonce, variant),
      ciphertext: sodium.to_base64(sodium.crypto_secretbox_easy(payload, nonce, key), variant)
    };
    assert.deepEqual(await openSessionAccept({ sessionKeyB64, envelope }),
      turn_renewal === true ? { sessionId, turnRenewal: true } : { sessionId });
  }
});
