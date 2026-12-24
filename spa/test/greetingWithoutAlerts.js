/** `greeting` as a bridge that predates alerts and levels (3.69.0) sends it. */
export const withoutAlerts = (greeting) => ({
  ...greeting,
  capabilities: greeting.capabilities.filter((name) => name !== "alerts.v1"),
  events: greeting.events.filter((name) => name !== "alerts.changed"),
});
