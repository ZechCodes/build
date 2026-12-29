import { expect, it } from "vitest";
import { uploadProof } from "../src/core/uploadProof.js";

it("keeps proof on one page and binds every attempt to its session", async () => {
  const context = { session: { sessionId: "first" } };
  const key = crypto.randomUUID();
  const original = await uploadProof(context, key);
  context.session.sessionId = "second";
  const next = await uploadProof(context, key);
  expect(next.resume_public_key).toBe(original.resume_public_key);
  expect((await uploadProof({ ...context }, key)).resume_public_key).not.toBe(next.resume_public_key);
  const decode = text => Uint8Array.from(atob(text), ch => ch.charCodeAt(0));
  const publicKey = await crypto.subtle.importKey("raw", decode(next.resume_public_key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const valid = proof => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey,
    decode(proof.resume_signature), new TextEncoder().encode(`build-upload-v1\n${key}\nsecond`));
  expect(await valid(original)).toBe(false);
  expect(await valid(next)).toBe(true);
});
