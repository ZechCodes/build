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

function reachabilityHint(hostname) {
  return hostname.endsWith(".ts.net")
    ? "Check that Tailscale is connected to the same network on both devices."
    : "Check your network access and whether this device trusts the certificate.";
}

// The selection only carries a canonical origin after validating the listing
// and the saved choice. A failed Automatic candidate is never a pin.
export function pinnedHttpsProblem({ selectedOption, selection, needsConsent }, reason) {
  if (!selectedOption || needsConsent || selection.kind !== "http" || !reason?.startsWith("http-")) return null;
  const { hostname, port } = new URL(selection.origin);
  const address = hostname + ":" + (port || "443");
  if (reason === "http-network" || reason === "http-failed") {
    return { title: "This device can’t reach or verify " + address, message: reachabilityHint(hostname) };
  }
  return {
    title: "Couldn’t connect to " + address,
    message: connectionProblems.get(reason) || "Try again or switch to Automatic.",
  };
}
