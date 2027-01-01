// Vite can emit even a statically reachable module as a separate, hashed
// re-export for a lazy caller. Include those tiny files in the idle pass too.
import { defineChunk } from "./loadChunk.js";

export const loadInboxCreate = defineChunk("inboxCreate", () => import("./inboxCreate.js"));
export const loadWorkspaceReview = defineChunk("workspaceReviewEntry", () => import("./workspaceReviewEntry.js"));
export const loadDirectSetup = defineChunk("directHttpsSetup", () => import("../directHttpsSetup.js"));
export const loadVoiceSocket = defineChunk("wss", () => import("./voiceAgent/wss.js"));
export const loadDeviceContexts = defineChunk("deviceContexts", () => import("./deviceContexts.js"));
export const loadDeviceReconnect = defineChunk("deviceReconnect", () => import("./deviceReconnect.js"));
export const loadDevices = defineChunk("devices", () => import("../devices.js"));
export const loadConnection = defineChunk("connection", () => import("../connection.js"));
export const loadAppState = defineChunk("appState", () => import("../appState.js"));
export const loadScopedSync = defineChunk("scopedSyncRuntime", () => import("./scopedSyncRuntime.js"));
export const loadTaskFeed = defineChunk("taskFeed", () => import("./taskFeed.js"));
export const loadTaskWaiting = defineChunk("taskWaitingOnCache", () => import("./taskWaitingOnCache.js"));
