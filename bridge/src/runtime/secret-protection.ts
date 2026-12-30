import { spawn } from "node:child_process";

import { windowsPowerShellPath } from "./windows-system-paths.ts";

/**
 * Encrypts a cloud credential before it is written to disk on Windows.
 *
 * A private ACL keeps other accounts away from a file while Windows is running
 * and enforcing it. It does nothing for a copy of the file that has left that
 * protection: a backup, a synchronised folder, a disk image, a drive read from
 * another system. With DPAPI in the current-user scope the stored bytes can be
 * decrypted only by this Windows account on this machine, so such a copy holds
 * no usable key.
 *
 * It is not a defence against a program already running as the same user: that
 * program can ask DPAPI for the plaintext exactly as the Bridge does. On other
 * platforms the secret is stored as given and the private file mode is the
 * protection.
 *
 * The secret travels to and from PowerShell on standard input and output,
 * base64 encoded, so it never appears in a command line or the environment.
 */
const PROTECTED_PREFIX = "dpapi:v1:";
const ENTROPY = "VibeCoding/cloud-credential/v1";
const TOOL_TIMEOUT_MS = 30_000;

function script(operation: "Protect" | "Unprotect"): string {
  return [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$entropy=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}')`,
    `$result=[Security.Cryptography.ProtectedData]::${operation}($data,$entropy,` +
      "[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("; ");
}

async function runDpapi(operation: "Protect" | "Unprotect", input: Buffer): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const environment = { ...process.env };
    delete environment.PSModulePath;
    const child = spawn(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script(operation)], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: environment,
    });
    let output = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, TOOL_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 64 * 1024) child.kill("SIGKILL");
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      const text = output.trim();
      if (code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(text)) {
        // Deliberately without detail: the tool's own message may quote its input.
        reject(new Error(operation === "Protect"
          ? "Windows could not protect the credential for this user"
          : "The stored credential cannot be decrypted by this Windows user on this computer"));
        return;
      }
      resolve(Buffer.from(text, "base64"));
    });
    child.stdin.end(input.toString("base64"), "ascii");
  });
}

export function isProtectedSecret(stored: string): boolean {
  return stored.startsWith(PROTECTED_PREFIX);
}

/** The text to write to disk for `secret` on this platform. */
export async function protectSecretForStorage(
  secret: string,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (targetPlatform !== "win32") return secret;
  const blob = await runDpapi("Protect", Buffer.from(secret, "utf8"));
  return `${PROTECTED_PREFIX}${blob.toString("base64")}`;
}

/**
 * The secret behind what was read from disk. A value without the prefix is a
 * credential stored before protection existed, or on another platform, and is
 * returned unchanged so an existing configuration keeps working.
 */
export async function revealStoredSecret(stored: string): Promise<string> {
  if (!isProtectedSecret(stored)) return stored;
  const encoded = stored.slice(PROTECTED_PREFIX.length);
  if (process.platform !== "win32" || encoded.length === 0 || encoded.length > 16 * 1024 ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) {
    throw new Error("The stored credential cannot be decrypted by this Windows user on this computer");
  }
  return (await runDpapi("Unprotect", Buffer.from(encoded, "base64"))).toString("utf8");
}
