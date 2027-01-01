import { isTailscaleHostname } from "./httpEndpoint.js";

export const connectionProblems = new Map([
  ["http-sign-in", "Sign in with an account that can access this device."],
  ["http-wrong-bridge", "This HTTPS address answered as a different device."],
  ["http-permission", "Allow local network access in your browser to use this address."],
  ["http-permission-denied", "Allow local network access for this site in your browser settings."],
  ["http-rate-limited", "Too many connection requests. Wait a moment and try again."],
  ["http-network", "Couldn’t reach or verify this HTTPS address. Check network access and certificate trust."],
  ["http-auth", "Your account couldn’t authorize this HTTPS connection."],
  ["http-unsupported", "Update the Build bridge to use this HTTPS connection."],
  ["http-desktop-update", "Update the Build desktop app to use this HTTPS connection."],
]);

export const recoveryReason = (context) => context?.blocked || context?.retryingAfter;

// The selection only carries a canonical origin after validating the listing
// and the saved choice. A failed Automatic candidate is never a pin.
export function pinnedHttpsProblem({ selectedOption, selection, needsConsent }, reason, name = "this device") {
  if (!selectedOption || needsConsent || selection.kind !== "http" || !reason?.startsWith("http-")) return null;
  const { hostname, host } = new URL(selection.origin);
  const unreachable = reason === "http-network" || reason === "http-failed";
  if (isTailscaleHostname(hostname)) {
    return {
      title: unreachable ? `Can’t reach ${name} over Tailscale` : `Couldn’t connect to ${name} over Tailscale`,
      address: selection.origin,
      message: unreachable ? "Check that Tailscale is on and connected to the same network on both devices."
        : connectionProblems.get(reason) || "Try again or switch to Automatic.",
    };
  }
  return {
    title: unreachable ? "This device can’t reach or verify " + host : "Couldn’t connect to " + host,
    message: unreachable ? "Check your network access and whether this device trusts the certificate."
      : connectionProblems.get(reason) || "Try again or switch to Automatic.",
  };
}
