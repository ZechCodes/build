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

it("marks the panel while the grants stand over the chat", () => {
  const panel = document.createElement("div");
  document.body.append(panel);
  const grants = createChatSecretGrants({
    context: { deviceId: "device", showGrantsImmediately: true },
    active: () => true,
  });
  const marked = () => panel.classList.contains("shows-secret-grants");
  try {
    expect(marked()).toBe(false);
    grants.sync(panel, { open: true, current: () => true });
    expect([marked(), Boolean(panel.querySelector(".chat-secret-grants"))]).toEqual([true, true]);
    grants.sync(panel, { open: false });
    expect([marked(), Boolean(panel.querySelector(".chat-secret-grants"))]).toEqual([false, false]);
  } finally {
    grants.close();
    panel.remove();
  }
});
