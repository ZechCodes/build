import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const sodium = createRequire(import.meta.url)('libsodium-wrappers');
import { authorizeConnectionSetup } from '../src/index.js';

test('the issuer sees only a commitment, and the authenticated reply is bound to the sealed request', async () => {
  await sodium.ready;
  const bridge = sodium.crypto_box_keypair();
  const encode = bytes => sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL_NO_PADDING);
  const decode = str => sodium.from_base64(str, sodium.base64_variants.ORIGINAL_NO_PADDING);
  let digest;
  const setup = await authorizeConnectionSetup({
    deviceId: 'test', generation: 'generation', transportKey: encode(bridge.publicKey),
    nonce: 'challenge', request: { action: 'edit', revision: 9 },
    approve: async hash => { digest = hash; return { challenge_id: 'ticket', token: 'test' }; },
  });
  const opened = JSON.parse(sodium.to_string(sodium.crypto_box_seal_open(
    decode(setup.sealed), bridge.publicKey, bridge.privateKey,
  )));
  const raw = decode(opened.payload);
  const [domain, device, generation, nonce, signing, reply, request] = JSON.parse(sodium.to_string(raw));
  assert.deepEqual([domain,device,generation,nonce,request], ['build.connection-setup.v1','test','generation','challenge',{action:'edit',revision:9}]);
  assert.equal(sodium.to_hex(new Uint8Array(await crypto.subtle.digest('SHA-256', raw))), digest);
  assert.ok(sodium.crypto_sign_verify_detached(decode(opened.signature), raw, decode(signing)));
  const seal = (binding, sender) => {
    const iv = sodium.randombytes_buf(24);
    const body = sodium.from_string(JSON.stringify({digest: binding, result: {revision:10}}));
    return encode(new Uint8Array([...iv, ...sodium.crypto_box_easy(body,iv,decode(reply),sender)]));
  };
  assert.throws(() => setup.open(seal('wrong',bridge.privateKey)));
  assert.throws(() => setup.open(seal(digest,sodium.crypto_box_keypair().privateKey)));
  assert.deepEqual(setup.open(seal(digest,bridge.privateKey)), {revision:10});
  setup.dispose();
  assert.throws(() => setup.open(seal(digest,bridge.privateKey)));
});
