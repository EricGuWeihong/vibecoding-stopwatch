import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";

import { WsBailianSocketFactory } from "../src/asr/ws-bailian-socket.ts";

test("ws Bailian socket sends Authorization only in the handshake and preserves frame types", async () => {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  let authorization = "";
  const frames: boolean[] = [];
  server.on("upgrade", (request, socket, head) => {
    authorization = request.headers.authorization ?? "";
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });
  wss.on("connection", (ws) => ws.on("message", (_data, isBinary) => {
    frames.push(isBinary);
    if (frames.length === 1) ws.send(JSON.stringify({ event: "ok" }));
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  assert.throws(() => new WsBailianSocketFactory().connect({
    url: new URL(`ws://127.0.0.1:${address.port}`), headers: { Authorization: "Bearer secret" },
  }), /must use wss/);
  const factory = new WsBailianSocketFactory({ allowInsecureLocalhost: true });
  const client = await factory.connect({ url: new URL(`ws://127.0.0.1:${address.port}`),
    headers: { Authorization: "Bearer secret" } });
  await client.sendText("text");
  await client.sendBinary(Buffer.alloc(4));
  assert.deepEqual(await client.receive(), { event: "ok" });
  await assert.rejects(client.receive(5), /timed out/);
  assert.equal(authorization, "Bearer secret");
  assert.deepEqual(frames, [false, true]);
  await client.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  wss.close();
});
