import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadDshCompanionConfig } from "../src/providers/dsh/companion-config.ts";
import { assertHighEntropyToken, generateCompanionToken } from "../src/providers/dsh/companion-token.ts";
import {
  companionTokenCliTest,
  DSH_COMPANION_CONFIG_FILE,
  DSH_COMPANION_TOKEN_FILE,
  main,
} from "../src/providers/dsh/companion-token-cli.ts";

test("companion token check accepts generated tokens", () => {
  for (let count = 0; count < 2_000; count += 1) assertHighEntropyToken(randomBytes(32).toString("base64url"));
  for (const bytes of [32, 33, 34, 48, 64, 192]) assertHighEntropyToken(randomBytes(bytes).toString("base64url"));
  const token = generateCompanionToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
  assert.notEqual(token, generateCompanionToken());
});

test("companion token check rejects malformed and low-entropy values without echoing them", () => {
  const malformed: unknown[] = [undefined, null, 42, "", "short", "a".repeat(42), "a".repeat(257),
    `${"Ab3_".repeat(10)}+/=`, randomBytes(31).toString("base64url"), `${randomBytes(32).toString("base64url")}==`,
    // 45 characters cannot be base64url of whole bytes.
    randomBytes(33).toString("base64url").padEnd(45, "A")];
  for (const value of malformed) assert.throws(() => assertHighEntropyToken(value), /256 random bits/u);
  const weak = [
    "x".repeat(43), // one repeated character: accepted by every release up to 0.1.7
    "a".repeat(64),
    "ab".repeat(22), // short period
    "0123456789abcdef".repeat(3), // 16 distinct characters, periodic
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ", // alphabet run
    "0123456789".repeat(4) + "abcd", // digit runs
    "password".repeat(5) + "1234", // dictionary filler
    `${"A".repeat(30)}${randomBytes(10).toString("base64url")}`.slice(0, 44), // mostly padding
    "aAbBcCdDeEfFgG".repeat(4).slice(0, 44), // 14 distinct characters
  ];
  for (const value of weak) {
    assert.throws(() => assertHighEntropyToken(value), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not random enough/u);
      assert.equal(error.message.includes(value), false);
      return true;
    }, value);
  }
});

test("companion:token writes a private token and a matching Bridge config without printing the token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-companion-token-"));
  try {
    const output: string[] = [];
    await main(["--config-dir", directory, "--port", "27999"], { environment: {}, write: (text) => output.push(text) });
    const tokenPath = join(directory, DSH_COMPANION_TOKEN_FILE);
    const token = (await readFile(tokenPath, "utf8")).trim();
    assertHighEntropyToken(token);
    assert.equal(output.join("").includes(token), false);
    assert.match(output.join(""), /Companion token created/u);
    // The Bridge loads exactly what the command wrote, through its private-file checks.
    assert.deepEqual(await loadDshCompanionConfig(join(directory, DSH_COMPANION_CONFIG_FILE)), { port: 27999, token });

    await assert.rejects(main(["--config-dir", directory], { environment: {}, write: () => undefined }), /already exists.*--rotate/u);
    assert.equal((await readFile(tokenPath, "utf8")).trim(), token);

    output.length = 0;
    await main(["--config-dir", directory, "--check"], { environment: {}, write: (text) => output.push(text) });
    assert.match(output.join(""), /private and well formed/u);
    assert.equal((await readFile(tokenPath, "utf8")).trim(), token);

    output.length = 0;
    await main(["--config-dir", directory, "--rotate"], {
      environment: { VIBECODING_HARNESS_COMPANION_TOKEN: token }, write: (text) => output.push(text) });
    const rotated = (await readFile(tokenPath, "utf8")).trim();
    assert.notEqual(rotated, token);
    // --rotate without --port keeps the configured port.
    assert.deepEqual(await loadDshCompanionConfig(join(directory, DSH_COMPANION_CONFIG_FILE)), { port: 27999, token: rotated });
    const text = output.join("");
    assert.match(text, /WARNING: VIBECODING_HARNESS_COMPANION_TOKEN is set/u);
    assert.equal(text.includes(token) || text.includes(rotated), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("companion:token argument parsing is strict", () => {
  const parse = companionTokenCliTest.parseArguments;
  assert.equal(parse(["--config-dir", "C:\\tmp\\x"]).rotate, false);
  assert.equal(parse(["--rotate", "--port", "28000", "--config-dir", "x"]).port, 28000);
  assert.throws(() => parse(["--port", "80"]), /port/u);
  assert.throws(() => parse(["--token", "value"]), /argument/u);
  assert.throws(() => parse(["--config-dir"]), /argument/u);
  assert.throws(() => parse(["--rotate", "--check"]), /cannot be combined/u);
});
