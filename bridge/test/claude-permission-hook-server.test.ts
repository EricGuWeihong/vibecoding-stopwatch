import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";

import { ClaudePermissionHookServer } from "../src/providers/claude/permission-hook-server.ts";

const TOKEN = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function post(port: number, token: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port, path: "/v1/claude/permission", method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (response) => {
      let output = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { output += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: output }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

test("Claude PermissionRequest server binds loopback and authenticates an exact private token", async () => {
  const server = new ClaudePermissionHookServer({ token: TOKEN, handle: async (payload) => ({ accepted: payload }) });
  const port = await server.listen(0);
  try {
    const accepted = await post(port, TOKEN, '{"tool":"Bash"}');
    assert.equal(accepted.status, 200);
    assert.deepEqual(JSON.parse(accepted.body), { accepted: { tool: "Bash" } });
    assert.equal((await post(port, `${TOKEN}x`, '{}')).status, 401);
    assert.equal((await post(port, TOKEN, '{')).status, 401);
  } finally {
    await server.close();
  }
});

test("Claude PermissionRequest server rejects weak credentials and oversized limits", () => {
  assert.throws(() => new ClaudePermissionHookServer({ token: "short", handle: async () => ({}) }), /256 random bits/u);
  assert.throws(() => new ClaudePermissionHookServer({ token: TOKEN, maxRequestBytes: 300_000, handle: async () => ({}) }), /request limit/u);
});
