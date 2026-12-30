import { watchDisplayText } from "../../ui/watch-font.ts";

/** Device field capacities (watch_bridge_state.h: 161 / 513 bytes incl. terminator). */
export const DSH_APPROVAL_TITLE_BYTES = 160;
export const DSH_APPROVAL_DETAIL_BYTES = 512;

export type DshApprovalIntent = "command" | "edit" | "read" | "network" | "tool";

/** What the wearer is asked to allow, in words the Watch font can draw. */
export const DSH_APPROVAL_VERBS: Readonly<Record<Exclude<DshApprovalIntent, "tool">, string>> = {
  command: "执行命令",
  edit: "修改文件",
  read: "读取文件",
  network: "访问网络",
};
const TOOL_VERB = "使用工具";

const COMMAND_TOOL = /(?:^|_)(?:shell|bash|sh|zsh|pwsh|powershell|cmd|exec|terminal|run_command|execute_command)(?:$|_)/u;
const EDIT_TOOL = /write|edit|patch|replace|create_file|notebook|delete_file|move_file|rename/u;
const READ_TOOL = /^(?:read|read_file|read_image|view|view_file|cat|open_file)$/u;
const NETWORK_TOOL = /web|fetch|http|url|browse|download|curl/u;

export function classifyDshTool(toolName: string): DshApprovalIntent {
  const name = toolName.trim().toLowerCase().replace(/[\s.-]+/gu, "_");
  if (COMMAND_TOOL.test(name)) return "command";
  if (NETWORK_TOOL.test(name)) return "network";
  if (READ_TOOL.test(name)) return "read";
  if (EDIT_TOOL.test(name)) return "edit";
  return "tool";
}

type Row = Record<string, unknown>;
function row(value: unknown): value is Row { return !!value && typeof value === "object" && !Array.isArray(value); }

function text(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && value.length && value.every((part) => typeof part === "string")) return value.join(" ");
  return null;
}

/** Argument keys that name the operation itself, per intent, in preference order. */
const SUBJECT_KEYS: Readonly<Record<Exclude<DshApprovalIntent, "tool">, readonly string[]>> = {
  command: ["command", "cmd", "script", "commandLine", "command_line", "input"],
  edit: ["file_path", "filePath", "path", "target_file", "file", "filename", "notebook_path", "paths"],
  read: ["file_path", "filePath", "path", "target_file", "file", "paths"],
  network: ["url", "uri", "href", "link", "query", "q"],
};
const PATCH_KEYS = ["patch", "input", "diff"] as const;
/** Detail parts are joined with this; the Watch folds line breaks into spaces anyway. */
const DETAIL_SEPARATOR = " · ";

function presentKeys(args: Row, keys: readonly string[]): string[] {
  return keys.filter((key) => text(args[key]) !== null);
}

/** Paths named by an apply_patch body ("*** Update File: a.ts"). */
function patchPaths(patch: string): string | null {
  const paths = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu)].map((match) => match[1].trim());
  return paths.length ? [...new Set(paths)].join(", ") : null;
}

/** Cuts on a code point boundary and marks the cut, so the result fits `maxBytes` of UTF-8. */
export function fitUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const ellipsis = "…";
  const budget = maxBytes - Buffer.byteLength(ellipsis, "utf8");
  let bytes = 0;
  let out = "";
  for (const character of value) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    out += character;
  }
  return `${out.trimEnd()}${ellipsis}`;
}

export interface DshApprovalDisplayInput {
  readonly toolName: string;
  /** The tool's arguments as DSH sent them: a JSON string, or any text. */
  readonly arguments: string;
  /** Conversation title; appended to the intent when it is readable on the Watch. */
  readonly sessionTitle?: string | null;
}

export interface DshApprovalDisplay {
  readonly intent: DshApprovalIntent;
  readonly title: string;
  readonly detail: string;
  /** False when the detail had to be shortened; such an approval is answered on the computer only. */
  readonly complete: boolean;
}

/**
 * The approval as the Watch shows it: an intent title ("执行命令 · 会话") and a
 * detail that starts with the operation itself - the command, the path, the URL
 * - followed by every other argument as compact JSON (only `description`, the
 * agent's own label for the call, is left out). Nothing the tool receives is
 * hidden: when two keys could each be the operation (`command` and `script`),
 * neither is promoted and both appear with their names. A detail that does not
 * fit the device field in full is reported as incomplete. Display only: the
 * approval stays bound to the complete context through its signature.
 */
export function describeDshApproval(input: DshApprovalDisplayInput): DshApprovalDisplay {
  let parsed: unknown = undefined;
  try { parsed = JSON.parse(input.arguments); } catch { parsed = undefined; }
  const compact = parsed === undefined ? input.arguments : JSON.stringify(parsed);
  const intent = classifyDshTool(input.toolName);
  const parts: string[] = [];
  if (row(parsed)) {
    const args = parsed;
    const candidates = intent === "tool" ? [] : presentKeys(args, SUBJECT_KEYS[intent]);
    // Exactly one candidate is shown plainly up front; with several, none is
    // promoted (a harmless `command` must not stand in for a `script`).
    const subjectKey = candidates.length === 1 ? candidates[0]! : null;
    let subject = subjectKey ? text(args[subjectKey]) : null;
    if (intent === "edit" && candidates.length === 0) {
      // The paths a patch touches lead; the patch body itself stays in the arguments below.
      const patchKey = PATCH_KEYS.find((key) => typeof args[key] === "string");
      subject = patchKey ? patchPaths(args[patchKey] as string) : null;
    }
    // `description` is the agent's own label for a shell call and adds nothing
    // the command does not show. For any other tool it may be real content
    // (a `write_issue` body), so it stays.
    const rest = Object.fromEntries(Object.entries(args).filter(([key]) =>
      key !== subjectKey && !(intent === "command" && subject !== null && key === "description")));
    if (subject?.trim()) parts.push(subject.trim());
    if (Object.keys(rest).length > 0 || !parts.length) parts.push(JSON.stringify(rest));
  } else {
    // Not an object: a patch body, or text that is not JSON. Shown whole, after
    // the paths a patch names.
    const raw = typeof parsed === "string" ? parsed : parsed === undefined ? input.arguments : null;
    const paths = intent === "edit" && raw ? patchPaths(raw) : null;
    if (paths) parts.push(paths);
    if (compact.trim()) parts.push(compact.trim());
  }
  const verb = intent === "tool" ? `${TOOL_VERB} ${input.toolName.trim()}` : DSH_APPROVAL_VERBS[intent];
  const session = input.sessionTitle ? watchDisplayText(input.sessionTitle.replace(/\s+/gu, " ")) : null;
  // A conversation title that would come out as mostly "?" says nothing; leave it off.
  const readableSession = session && session.total > 0 && session.missing <= Math.max(1, session.total * 0.2)
    ? session.text.trim() : "";
  const title = fitUtf8(watchDisplayText(readableSession ? `${verb} · ${readableSession}` : verb).text,
    DSH_APPROVAL_TITLE_BYTES);
  // The Watch folds line breaks into spaces anyway; fold every whitespace run
  // first so a multi-line command is not mistaken for undrawable text.
  const fullDetail = (parts.join(DETAIL_SEPARATOR) || input.toolName).replace(/\s+/gu, " ").trim();
  const shown = watchDisplayText(fullDetail);
  // Characters the Watch cannot draw either become "?" (missing) or, for emoji
  // and joiners, disappear (not counted in total).
  const lost = shown.missing > 0 || shown.total !== [...fullDetail].length;
  const detail = fitUtf8(shown.text, DSH_APPROVAL_DETAIL_BYTES);
  // The wearer must be able to read every argument they approve: a detail that
  // had to be shortened, or that holds characters the Watch font cannot draw,
  // is reported as incomplete, and the caller then does not offer the approval
  // on the Watch at all - it is answered on the computer.
  return { intent, title, detail, complete: !lost && detail === shown.text };
}
