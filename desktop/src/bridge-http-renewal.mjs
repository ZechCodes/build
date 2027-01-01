import { segment, verifiedMint } from "./bridge-http-contract.mjs";

// Renewal starts at least ten seconds before the Opening ends. Leave room for PATCH.
const RENEWAL_BUDGET_MS = 8000;
const END_TIMEOUT_MS = 2000;
const RETRIED = new Set(["unauthorized", "network_error"]);
const SAME_SIGN_IN = [
  "account_id", "device_id", "origin", "option_id", "endpoint_epoch", "family_id", "issuer", "scope",
];

const credentialsPath = (mint) => `/api/devices/${segment(mint.device_id)}/http-credentials`;
const unanswered = (error) => !error.status || error.status >= 500;

/** Gets a handle its next bridge credential. After a routine refresh the
 * request also carries the replaced access token, which lets the server move
 * this one bridge sign-in to the new token. */
export function createCredentialRenewal({ hosted, hostedAs, getAuth, isActive, hostedOrigin }) {
  function request(handle, { accessToken, previousToken }, timeoutMs) {
    const { mint } = handle;
    return hosted(
      credentialsPath(mint),
      {
        family_id: mint.family_id,
        ...(mint.option_id && { option_id: mint.option_id }),
        endpoint_epoch: mint.endpoint_epoch,
        ...(previousToken && { previous_token: previousToken }),
      },
      handle,
      { accessToken, timeoutMs },
    );
  }

  /** Asks at most twice. A refusal can mean another connection has just moved
   * the shared sign-in, so the second request reads the tokens again. */
  async function requestTwice(handle, moves) {
    const deadline = performance.now() + RENEWAL_BUDGET_MS;
    const attempt = () => {
      const auth = getAuth() ?? {};
      if (auth.previousToken) moves.push(auth);
      return request(handle, auth, Math.max(1, deadline - performance.now()));
    };
    try {
      return await attempt();
    } catch (error) {
      // A deployment can leave ingress answering 503, then 404. Let the
      // bridge decide whether the existing Opening can continue in place.
      // A lost move or a refusal still requires a successful retry.
      if (error.status === 404 || error.status >= 500) return handle.mint;
      if (!moves.length && ["network_error", "timeout"].includes(error.code)) return handle.mint;
      if (!RETRIED.has(error.code)) throw error;
      return attempt();
    }
  }

  /** After a failed move the server may hold this sign-in under either token.
   * The old one goes first: a move that lands later is then refused. */
  async function endSignIn(mint, { accessToken, previousToken }) {
    const path = `${credentialsPath(mint)}/${segment(mint.family_id)}`;
    const end = (token) => hostedAs(token, path, { method: "DELETE", timeoutMs: END_TIMEOUT_MS });
    await end(previousToken)
      .catch((error) => unanswered(error) && end(previousToken))
      .catch(() => {});
    await end(accessToken).catch(() => {});
  }

  return async function renewCredential(handle) {
    const { mint } = handle;
    const moves = [];
    try {
      const expected = Object.fromEntries(SAME_SIGN_IN.map((key) => [key, mint[key]]));
      const next = await requestTwice(handle, moves);
      return next === mint ? mint : verifiedMint(next, expected, hostedOrigin);
    } catch (error) {
      // The caller closes the connection on any failure; it never waits for this.
      if (isActive(handle) && moves.length) void endSignIn(mint, moves.at(-1));
      throw error;
    }
  };
}
