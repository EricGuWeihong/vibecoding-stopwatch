import { createHash } from "node:crypto";

/** The paired computer ID, not its editable display name, owns this DNS name. */
export function windowsBridgeHostname(hostId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(hostId)) {
    throw new Error("invalid Bridge host ID for discovery");
  }
  const original = hostId.toLowerCase();
  const readable = original.replace(/[._]/gu, "-").replace(/-+$/u, "");
  const prefix = `vibecoding-${readable}`;
  // Preserve identity when normalising punctuation or shortening a DNS label.
  const label = readable !== original || prefix.length > 63
    ? `${prefix.slice(0, 54).replace(/-+$/u, "")}-${createHash("sha256").update(hostId).digest("hex").slice(0, 8)}`
    : prefix;
  return `${label}.local`;
}
