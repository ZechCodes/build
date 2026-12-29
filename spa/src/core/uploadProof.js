import { encodeUploadBytes } from "./fileUploadsModel.js";

// A signed-in browser that learns a resume key still cannot take over a
// transfer. Keep the signing key non-exportable and scoped to this page and
// paired device. Reconnecting replaces the session, not its device context.
const signingKeys = new WeakMap();

export async function uploadProof(context, resumeKey) {
  const sessionId = context.session?.sessionId;
  if (!sessionId) throw new Error("Upload interrupted. Waiting for the computer to reconnect.");
  if (!signingKeys.has(context)) {
    signingKeys.set(context, crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]));
  }
  const { publicKey, privateKey } = await signingKeys.get(context);
  const message = new TextEncoder().encode(`build-upload-v1\n${resumeKey}\n${sessionId}`);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, message);
  return {
    resume_key: resumeKey,
    resume_public_key: encodeUploadBytes(await crypto.subtle.exportKey("raw", publicKey)),
    resume_signature: encodeUploadBytes(signature),
  };
}
