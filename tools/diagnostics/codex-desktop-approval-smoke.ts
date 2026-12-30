import { DesktopIpcClient } from "../../bridge/src/providers/codex/desktop-ipc-client.ts";

// Read-only: no turn start/resume, focus, permission decision or user text output.
const sessionId = process.argv[2] ?? process.env.CODEX_THREAD_ID;
if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) throw new Error("Pass one exact Desktop Task ID");
const client = new DesktopIpcClient();
let owner: string | undefined;
let snapshots = 0, requests = 0;
const unsubscribe = client.subscribe((event) => {
  if (event.method !== "thread-stream-state-changed" || event.sourceClientId !== owner ||
      event.version !== 11 || !event.params || typeof event.params !== "object") return;
  const params = event.params as Record<string, unknown>;
  if (params.conversationId !== sessionId || !params.change || typeof params.change !== "object") return;
  const change = params.change as Record<string, unknown>;
  if (change.type === "snapshot" && change.conversationState && typeof change.conversationState === "object") {
    const state = change.conversationState as Record<string, unknown>;
    snapshots++;
    requests = Array.isArray(state.requests) ? state.requests.length : -1;
    console.log(JSON.stringify({ event: "readonly-desktop-snapshot", requestCount: requests,
      approvalRequestCount: Array.isArray(state.requests) ? state.requests.filter((request) =>
        request && typeof request === "object" && "method" in request && String(request.method).endsWith("requestApproval")).length : 0 }));
  }
});
try {
  await client.connect();
  console.log("DESKTOP_IPC_HANDSHAKE_OK");
  const found = await client.request("thread-owner-discovery", { hostId: "local", conversationId: sessionId }, { version: 1 });
  if (found.resultType !== "success" || typeof found.handledByClientId !== "string") throw new Error("No existing Desktop owner");
  owner = found.handledByClientId;
  await client.broadcast("thread-stream-following-changed", { conversationId: sessionId, hostId: "local", following: true }, 1, [owner]);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  console.log(JSON.stringify({ readonly: true, snapshots, requestCount: requests, noApprovalSent: true }));
  if (snapshots === 0) throw new Error("Desktop did not publish a readable current Task snapshot");
} finally {
  try {
    if (owner) await client.broadcast("thread-stream-following-changed", { conversationId: sessionId, hostId: "local", following: false }, 1, [owner]);
  } catch { /* Disconnection already retires this read-only follower. */ }
  finally { unsubscribe(); client.close(); }
}
