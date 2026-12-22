// @vitest-environment jsdom
import { expect, it } from "vitest";
import { createChatSecretGrants } from "../src/core/chatSecretGrants.js";

it("forgets immediate display after a closed sync", () => {
  const panel = document.createElement("div");
  document.body.append(panel);
  const grants = createChatSecretGrants({
    context: { deviceId: "device", showGrantsImmediately: true },
    active: () => true,
  });
  const recipient = { project_id: "project", owner_id: "owner", agent_id: "agent",
    conversation_id: "conversation", generation: "thread" };
  try {
    grants.sync(panel, { open: false });
    grants.sync(panel, { open: true, recipient, current: () => true });
    expect(panel.querySelector(".chat-secret-grants")).toBeNull();
  } finally {
    grants.close();
    panel.remove();
  }
});
