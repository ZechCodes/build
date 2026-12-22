import { describe, expect, it, vi } from "vitest";
import { createChatRepository } from "../src/core/chatRepository.js";

const ADDRESS = { entityId: "run-1", agentId: "agent-1", conversationId: "conversation-1", threadId: "thread-1", threadGenerationRevision: 1 };
const VOICE = { name: "voice-message.webm", path: "/store/voice", mime: "audio/webm", size: 5 };
const SECRET = {
  secret_id: "sec_chat", request_id: "11111111-1111-4111-8111-111111111111", name: "CHAT_TOKEN", ttl_seconds: null,
  grant: { scope: "agent", agent_id: "agent-1", conversation_id: "conversation-1", generation: "thread-1" },
  scope: { owner_id: "run-1", conversation_id: "conversation-1", generation: "thread-1", draft_id: null },
  created_at: 1_800_000_000, attached_at: null, expires_at: null, revoked_at: null, revision: 1, status: "staged",
};
const CONTEXT = { version: 1, items: [{ kind: "file", path: "src/a.js" }] };

function draftingController() {
  const call = vi.fn(async () => ({}));
  let operation = 0;
  const repository = createChatRepository({ scope: { deviceId: "device-1" }, call, createOperationId: () => `operation-${++operation}` });
  repository.configureCapabilities({
    api_version: "3.36.0", capabilities: ["messages.context", "secrets.attachments", "secrets.sealedUpload", "secrets.metadataEvents"],
  });
  const controller = repository.controller(ADDRESS);
  controller.writeDraft({ body: "half a thought", secrets: [SECRET], viewing_context: CONTEXT, attachments: [{ name: "a", status: "ready", descriptor: VOICE }] });
  return { call, controller };
}
const recording = { body: "", attachments: [VOICE] };
const words = { body: "half a thought", secrets: [SECRET], viewing_context: CONTEXT, attachments: [] };

describe("a message that is not the draft's words", () => {
  it("takes the files and the context, and leaves the words with their secrets", async () => {
    const { call, controller } = draftingController();
    const submission = controller.captureSubmission(recording, { standalone: true });
    expect(controller.readDraft()).toMatchObject(words);
    await controller.post(submission);
    const params = call.mock.calls[0][1];
    expect(params).toMatchObject({ body: "", attachments: [VOICE], viewing_context: CONTEXT });
    expect(params.secret_ids || []).toEqual([]);
    expect(controller.readDraft()).toMatchObject(words);
  });

  it("is kept beside the words when it is refused, never put over them", async () => {
    const { call, controller } = draftingController();
    const submission = controller.captureSubmission(recording, { standalone: true });
    const refusal = new Error("refused");
    call.mockRejectedValueOnce(refusal);
    await expect(controller.post(submission)).rejects.toThrow("refused");
    expect(controller.restoreRejected(submission, refusal)).toBe("retained");
    expect(controller.readDraft()).toMatchObject(words);
    expect(controller.retryableFailures()).toMatchObject([{ message: { attachments: [VOICE] }, error: "refused" }]);
    expect(controller.recoveries()).toHaveLength(1);
  });

  it("still empties the whole draft for a typed message, and restores it when refused", () => {
    const { controller } = draftingController();
    const submission = controller.captureSubmission();
    expect(controller.readDraft()).toMatchObject({ body: "", attachments: [], secrets: [] });
    expect(controller.restoreRejected(submission, new Error("refused"))).toBe("restored");
    expect(controller.readDraft().body).toBe("half a thought");
  });

  it("leaves the words of a new agent's draft too", () => {
    const repository = createChatRepository({ scope: { deviceId: "device-1" }, call: vi.fn(), createOperationId: () => "operation-1" });
    const controller = repository.provisional("new-agent", { entityId: "run-1", conversationId: "conversation-1" });
    controller.writeDraft({ body: "half a thought" });
    controller.captureProvisionalSubmission(recording, {}, { standalone: true });
    expect(controller.readDraft().body).toBe("half a thought");
  });
});
