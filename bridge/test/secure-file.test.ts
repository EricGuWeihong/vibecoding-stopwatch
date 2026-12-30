import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertPrivateFileAccess,
  hardenPrivateFile,
  parseWindowsWhoamiSid,
  readPrivateFile,
  windowsPrivateAclScript,
} from "../src/runtime/secure-file.ts";

test("private file reader rejects permissive and symlinked secrets", async (context) => {
  if (process.platform === "win32") return context.skip("Unix permission fixture");
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-private-"));
  const secret = join(directory, "secret");
  const alias = join(directory, "alias");
  await writeFile(secret, "secret", { mode: 0o600 });
  assert.equal((await readPrivateFile(secret, 16)).toString("utf8"), "secret");
  await chmod(secret, 0o644);
  await assert.rejects(readPrivateFile(secret, 16), /current user/u);
  await chmod(secret, 0o600);
  await symlink(secret, alias);
  await assert.rejects(readPrivateFile(alias, 16), /non-symlink/u);
});

function runWindowsAclScenario(kind: "allowed" | "additional" | "orphaned" | "unreadable") {
  const encodedAclScript = Buffer.from(windowsPrivateAclScript(), "utf16le").toString("base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    `$kind='${kind}'`,
    `$aclScript=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedAclScript}'))`,
    "$fixtureOwner=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "function Rule($value) { [pscustomobject]@{AccessControlType='Allow';IdentityReference=[System.Security.Principal.SecurityIdentifier]::new($value)} }",
    "$rules=@((Rule $fixtureOwner.Value),(Rule 'S-1-5-18'),(Rule 'S-1-5-32-544'))",
    "if ($kind -eq 'additional') {$rules+= Rule 'S-1-5-32-545'}",
    // An orphaned or offline account is just a SID that is not allowed: refused, not an error.
    "if ($kind -eq 'orphaned') {$rules+= Rule 'S-1-5-21-1000-2000-3000-4000'}",
    "function Get-Acl { param($LiteralPath) if ($kind -eq 'unreadable') { throw 'denied' }; $acl=[pscustomobject]@{}; "
      + "Add-Member -InputObject $acl -MemberType ScriptMethod -Name GetOwner -Value { param($t) $fixtureOwner }.GetNewClosure(); "
      + "Add-Member -InputObject $acl -MemberType ScriptMethod -Name GetAccessRules -Value { param($a,$b,$t) $rules }.GetNewClosure(); $acl }",
    "& ([scriptblock]::Create($aclScript)) 'C:\\acl-fixture'",
  ].join("; ");
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true });
}

test("Windows ACL verifier compares SIDs and fails closed", (context) => {
  if (process.platform !== "win32") return context.skip("Windows ACL fixture");
  const allowed = runWindowsAclScenario("allowed");
  assert.equal(allowed.status, 0, allowed.stderr);
  const additional = runWindowsAclScenario("additional");
  assert.equal(additional.status, 22, additional.stderr);
  const orphaned = runWindowsAclScenario("orphaned");
  assert.equal(orphaned.status, 22, orphaned.stderr);
  const unreadable = runWindowsAclScenario("unreadable");
  assert.equal(unreadable.status, 23, unreadable.stderr);
});

test("Windows SID parser fails closed when whoami output is missing or malformed", () => {
  assert.equal(parseWindowsWhoamiSid('"DOMAIN\\user","S-1-5-21-100-200-300-400"'), "S-1-5-21-100-200-300-400");
  assert.throws(() => parseWindowsWhoamiSid('"DOMAIN\\user","not-a-sid"'), /resolve.*SID/iu);
  assert.throws(() => parseWindowsWhoamiSid(""), /resolve.*SID/iu);
});

test("concurrent Windows ACL checks share one PowerShell yet keep their own verdicts", async (context) => {
  if (process.platform !== "win32") return context.skip("Windows ACL fixture");
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-acl-batch-"));
  const privatePath = join(directory, "private");
  const sharedPath = join(directory, "shared");
  await writeFile(privatePath, "secret");
  await writeFile(sharedPath, "secret");
  await Promise.all([hardenPrivateFile(privatePath), hardenPrivateFile(sharedPath)]);
  // BUILTIN\Users (S-1-5-32-545) is not an allowed principal.
  const granted = spawnSync("icacls.exe", [sharedPath, "/grant", "*S-1-5-32-545:(R)"], { encoding: "utf8", windowsHide: true });
  assert.equal(granted.status, 0, granted.stderr);
  const results = await Promise.allSettled([
    assertPrivateFileAccess(privatePath), assertPrivateFileAccess(sharedPath), assertPrivateFileAccess(privatePath),
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[2].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.match(String((results[1] as PromiseRejectedResult).reason), /not private.*exit 22/u);
  // A lone check still runs (and fails) through the single-file script.
  await assert.rejects(assertPrivateFileAccess(sharedPath), /not private.*exit 22/u);
});
