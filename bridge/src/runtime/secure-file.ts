import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { chmod, lstat, open, realpath } from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { promisify } from "node:util";

import { powerShellSystemTool, windowsPowerShellPath } from "./windows-system-paths.ts";

const execFileAsync = promisify(execFile);
const WINDOWS_SECURITY_TOOL_TIMEOUT_MS = 15_000;
/**
 * Each ACL check starts powershell.exe, which can take seconds on Windows
 * (more with endpoint security software), and parallel starts contend instead
 * of overlapping.
 * Bridge startup reads several private files at once, so checks requested within
 * this window share one PowerShell process.
 */
const WINDOWS_ACL_BATCH_WINDOW_MS = 20;

export function parseWindowsWhoamiSid(output: string): string {
  const match = /"(S-\d+(?:-\d+)+)"\s*$/u.exec(output.trim());
  if (!match) throw new Error("Cannot resolve the current Windows user SID");
  return match[1];
}

function windowsPowerShellEnvironment(path: string): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.PSModulePath;
  environment.VIBECODING_PRIVATE_FILE_PATH = path;
  return environment;
}

// Rules and owner are read as SecurityIdentifiers directly: translating account
// names to SIDs needs a domain lookup that is slow on managed machines and fails
// outright for orphaned or offline accounts.
export function windowsPrivateAclScript(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$p=if ($args.Count -gt 0) { $args[0] } else { $env:VIBECODING_PRIVATE_FILE_PATH }",
    "try {",
    "$acl=Get-Acl -LiteralPath $p",
    "$currentSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$allowedSids=@($currentSid,'S-1-5-18','S-1-5-32-544')",
    "$ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "if ($ownerSid -notin @($currentSid,'S-1-5-32-544')) { exit 21 }",
    "$bad=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowedSids })",
    "if ($bad) { exit 22 }",
    "} catch { exit 23 }",
  ].join("; ");
}

/**
 * The same checks as `windowsPrivateAclScript` (owner and rules read as SIDs),
 * once per path (newline-separated in VIBECODING_PRIVATE_FILE_PATHS), printing
 * that path's exit code on its own line instead of exiting with it.
 */
export function windowsPrivateAclBatchScript(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "foreach ($p in ($env:VIBECODING_PRIVATE_FILE_PATHS -split [char]10)) {",
    "$code=0",
    "try {",
    "$acl=Get-Acl -LiteralPath $p",
    "$currentSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$allowedSids=@($currentSid,'S-1-5-18','S-1-5-32-544')",
    "$ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "if ($ownerSid -notin @($currentSid,'S-1-5-32-544')) { $code=21 } else {",
    "$bad=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowedSids })",
    "if ($bad) { $code=22 } }",
    "} catch { $code=23 }",
    "[Console]::Out.WriteLine([string]$code)",
    "}",
  ].join("; ");
}

function windowsHardenPrivateAclScript(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$p=if ($args.Count -gt 0) { $args[0] } else { $env:VIBECODING_PRIVATE_FILE_PATH }",
    "$currentSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    "$allowedSids=@($currentSid,'S-1-5-18','S-1-5-32-544')",
    "$grant=('*' + $currentSid + ':(F)')",
    `$icacls=${powerShellSystemTool("icacls.exe")}`,
    "& $icacls $p '/inheritance:r' '/grant:r' $grant | Out-Null",
    "if ($LASTEXITCODE -ne 0) { exit 31 }",
    // App-container launches can stamp an explicit logon-session ACE even after
    // inheritance is removed. Remove each additional explicit grant through
    // icacls; Set-Acl would require SeSecurityPrivilege in managed environments.
    "$acl=Get-Acl -LiteralPath $p",
    "$additional=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowedSids } | ForEach-Object { $_.IdentityReference.Value } | Select-Object -Unique)",
    "foreach ($sid in $additional) { & $icacls $p '/remove:g' ('*' + $sid) | Out-Null; if ($LASTEXITCODE -ne 0) { exit 32 } }",
    "$acl=Get-Acl -LiteralPath $p",
    "$ownerSid=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value",
    "if ($ownerSid -notin @($currentSid,'S-1-5-32-544')) { exit 33 }",
    "$bad=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowedSids })",
    "if ($bad) { exit 34 }",
  ].join("; ");
}

export async function hardenPrivateFile(path: string): Promise<void> {
  if (process.platform === "win32") {
    await execFileAsync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command",
      windowsHardenPrivateAclScript()], {
      encoding: "utf8", timeout: WINDOWS_SECURITY_TOOL_TIMEOUT_MS, windowsHide: true,
      env: windowsPowerShellEnvironment(path),
    });
    return;
  }
  await chmod(path, 0o600);
}

export async function assertPrivateFileAccess(
  path: string,
  targetPlatform: NodeJS.Platform = platform(),
): Promise<void> {
  const file = await lstat(path);
  if (!file.isFile() || file.isSymbolicLink()) {
    throw new Error("Sensitive path must be a regular non-symlink file");
  }
  if (targetPlatform === "win32" && process.platform === "win32") {
    await assertWindowsPrivateAcl(path);
  } else if (process.platform !== "win32") {
    if ((file.mode & 0o077) !== 0 || file.uid !== userInfo().uid) {
      throw new Error("Sensitive file must be owned by and accessible only to the current user");
    }
  }
}

async function assertWindowsPrivateAcl(path: string): Promise<void> {
  // A path that cannot be carried on one line is never batched.
  if (/[\x00\r\n]/u.test(path)) return await assertWindowsPrivateAclNow(path);
  return await new Promise<void>((resolve, reject) => {
    queuedAclChecks.push({ path, resolve, reject });
    aclBatchTimer ??= setTimeout(flushAclChecks, WINDOWS_ACL_BATCH_WINDOW_MS);
  });
}

interface QueuedAclCheck {
  readonly path: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

let queuedAclChecks: QueuedAclCheck[] = [];
let aclBatchTimer: ReturnType<typeof setTimeout> | null = null;

function aclFailure(error: unknown): Error {
  const exitCode = typeof (error as NodeJS.ErrnoException & { code?: unknown })?.code === "number"
    ? ` (ACL check exit ${(error as NodeJS.ErrnoException & { code: number }).code})` : "";
  return new Error(`Sensitive file ACL is not private to the current Windows user${exitCode}`);
}

function flushAclChecks(): void {
  const batch = queuedAclChecks;
  queuedAclChecks = [];
  aclBatchTimer = null;
  if (batch.length === 1) {
    // A lone check runs exactly the single-file script, as it always did.
    assertWindowsPrivateAclNow(batch[0]!.path).then(batch[0]!.resolve, batch[0]!.reject);
    return;
  }
  void execFileAsync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", windowsPrivateAclBatchScript()], {
    encoding: "utf8", timeout: WINDOWS_SECURITY_TOOL_TIMEOUT_MS, windowsHide: true,
    env: { ...windowsPowerShellEnvironment(batch[0]!.path),
      VIBECODING_PRIVATE_FILE_PATHS: batch.map((check) => check.path).join("\n") },
  }).then(({ stdout }) => {
    const codes = stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    // Anything but exactly one numeric code per path fails every path closed.
    if (codes.length !== batch.length || codes.some((code) => !/^\d+$/u.test(code))) {
      for (const check of batch) check.reject(aclFailure(null));
      return;
    }
    batch.forEach((check, index) => {
      const code = Number(codes[index]);
      if (code === 0) check.resolve();
      else check.reject(aclFailure({ code }));
    });
  }, (error: unknown) => {
    for (const check of batch) check.reject(aclFailure(error));
  });
}

async function assertWindowsPrivateAclNow(path: string): Promise<void> {
  try {
    await execFileAsync(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", windowsPrivateAclScript()], {
      encoding: "utf8", timeout: WINDOWS_SECURITY_TOOL_TIMEOUT_MS, windowsHide: true,
      env: windowsPowerShellEnvironment(path),
    });
  } catch (error) {
    throw aclFailure(error);
  }
}

export async function readPrivateFile(
  path: string,
  maximumBytes: number,
  targetPlatform: NodeJS.Platform = platform(),
): Promise<Buffer> {
  const before = await lstat(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size <= 0 || before.size > maximumBytes) {
    throw new Error("Sensitive path must be a bounded regular non-symlink file");
  }
  await assertPrivateFileAccess(path, targetPlatform);
  const resolvedBefore = await realpath(path);
  const handle = await open(path, constants.O_RDONLY);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        await realpath(path) !== resolvedBefore) {
      throw new Error("Sensitive file changed while it was being opened");
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
      throw new Error("Sensitive file has an invalid size");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
