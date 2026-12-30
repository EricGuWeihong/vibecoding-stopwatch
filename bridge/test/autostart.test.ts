import assert from "node:assert/strict";
import test from "node:test";

import { autostartTest, renderAutostartArtifact } from "../src/runtime/autostart.ts";

test("macOS autostart is a throttled current-user LaunchAgent with exact argv", () => {
  const artifact = renderAutostartArtifact({
    targetPlatform: "darwin", homeDirectory: "/Users/tester",
    nodeExecutable: "/Users/tester/Vibe & Node/node", bridgeEntry: "/Users/tester/Vibe Coding/start.ts",
    configDirectory: "/Users/tester/Library/Application Support/VibeCoding",
  });
  assert.equal(artifact.path, "/Users/tester/Library/LaunchAgents/com.vibecoding.bridge.plist");
  assert.match(artifact.contents, /<key>ThrottleInterval<\/key><integer>30<\/integer>/u);
  assert.match(artifact.contents, /Vibe &amp; Node/u);
  assert.doesNotMatch(artifact.contents, /sudo|LaunchDaemons/u);
});

test("Windows autostart uses the current-user Startup folder and preserves spaced paths", () => {
  const artifact = renderAutostartArtifact({
    targetPlatform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: {
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
    },
    nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
    bridgeEntry: "C:\\Vibe Coding\\start.ts",
    configDirectory: "C:\\Users\\tester\\AppData\\Local\\VibeCoding",
  });
  assert.equal(artifact.path, "C:\\Users\\tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\VibeCoding Bridge.cmd");
  assert.match(artifact.contents, /start "" \/B "C:\\Program Files\\nodejs\\node\.exe" "C:\\Vibe Coding\\start\.ts"/u);
  assert.doesNotMatch(artifact.contents, /ProgramData|powershell|registry/iu);
});

test("autostart is dry-run by default and rejects ambiguous arguments", () => {
  assert.deepEqual(autostartTest.parseArguments([]), { install: false });
  assert.deepEqual(autostartTest.parseArguments(["--install"]), { install: true });
  assert.throws(() => autostartTest.parseArguments(["--install", "extra"]), /Usage/u);
  assert.throws(() => renderAutostartArtifact({
    targetPlatform: "win32", homeDirectory: "C:\\Users\\tester",
    environment: { LOCALAPPDATA: "C:\\Local", APPDATA: "C:\\Roaming" },
    nodeExecutable: "C:\\bad\"path\\node.exe", bridgeEntry: "C:\\Vibe\\start.ts",
  }), /double quote/u);
});
