import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A size-bounded log file the Bridge writes itself.
 *
 * Autostart used to redirect the process's output into one file with the shell,
 * which only ever appends: a Bridge that runs for months grows it without
 * limit, and a peer that can make the Bridge log can fill the disk. Here the
 * process owns the file, so it can stop at a size and rotate:
 *
 *   bridge.log -> bridge.log.1 -> bridge.log.2 -> (deleted)
 *
 * With the defaults that is at most 5 MiB per file and three files, 15 MiB in
 * all. Writes are synchronous and tiny, so lines keep their order and nothing
 * is lost if the process stops straight after logging why.
 */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_LOG_FILES = 3;

export interface RotatingLogOptions {
  readonly maxBytes?: number;
  /** Total files kept, the live one included. */
  readonly files?: number;
}

export class RotatingLogFile {
  readonly #path: string;
  readonly #maxBytes: number;
  readonly #files: number;
  #descriptor: number | null = null;
  #size = 0;

  constructor(path: string, options: RotatingLogOptions = {}) {
    if (!path || /[\x00\r\n]/u.test(path)) throw new Error("Invalid log file path");
    this.#path = path;
    this.#maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.#files = options.files ?? DEFAULT_LOG_FILES;
    if (!Number.isInteger(this.#maxBytes) || this.#maxBytes < 1_024 ||
        !Number.isInteger(this.#files) || this.#files < 1 || this.#files > 16) {
      throw new Error("Invalid log rotation limits");
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#open();
    // A file left over-size by an earlier version is rotated before first use.
    if (this.#size >= this.#maxBytes) this.#rotate();
  }

  #open(): void {
    this.#descriptor = openSync(this.#path, "a", 0o600);
    try { this.#size = statSync(this.#path).size; } catch { this.#size = 0; }
  }

  #rotate(): void {
    if (this.#descriptor !== null) { closeSync(this.#descriptor); this.#descriptor = null; }
    const archive = (index: number): string => `${this.#path}.${index}`;
    try {
      if (this.#files === 1) {
        rmSync(this.#path, { force: true });
      } else {
        rmSync(archive(this.#files - 1), { force: true });
        for (let index = this.#files - 2; index >= 1; index -= 1) {
          try { renameSync(archive(index), archive(index + 1)); } catch { /* that archive does not exist yet */ }
        }
        renameSync(this.#path, archive(1));
      }
    } catch {
      // Another process holds the file (a second Bridge, an editor). Logging
      // must go on, and the bound must hold, so start the live file afresh.
      try { rmSync(this.#path, { force: true }); } catch { /* keep appending rather than stop logging */ }
    }
    this.#open();
  }

  write(text: string | Uint8Array): void {
    const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text);
    if (bytes.byteLength === 0) return;
    if (this.#size > 0 && this.#size + bytes.byteLength > this.#maxBytes) this.#rotate();
    // One write larger than a whole file is cut to the limit rather than
    // allowed to break it.
    const bounded = bytes.byteLength > this.#maxBytes ? bytes.subarray(0, this.#maxBytes) : bytes;
    try {
      if (this.#descriptor === null) this.#open();
      writeSync(this.#descriptor!, bounded);
      this.#size += bounded.byteLength;
    } catch { /* a full or vanished disk must not take the Bridge down */ }
  }

  close(): void {
    if (this.#descriptor !== null) { try { closeSync(this.#descriptor); } catch { /* already closed */ } }
    this.#descriptor = null;
  }
}

type StreamWrite = typeof process.stdout.write;

/**
 * Sends everything the process writes to stdout and stderr into a rotating
 * file. Used by the autostart entry, where there is no terminal to read.
 * Returns a function that undoes it.
 */
export function redirectProcessOutputToRotatingLog(path: string, options: RotatingLogOptions = {}): () => void {
  const log = new RotatingLogFile(path, options);
  const originals: Array<readonly [NodeJS.WriteStream, StreamWrite]> = [];
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write;
    originals.push([stream, original]);
    stream.write = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown): boolean => {
      log.write(typeof chunk === "string" ? chunk : Buffer.from(chunk));
      const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
      if (typeof done === "function") queueMicrotask(() => (done as (error?: Error | null) => void)(null));
      return true;
    }) as StreamWrite;
  }
  // A crash is reported by Node straight to the stderr descriptor, which the
  // autostart entry discards. Record it here first; the default handling,
  // including the exit code, is left exactly as it was.
  const onFatal = (error: unknown): void => {
    log.write(`VibeCoding Bridge stopped on an unhandled error: ${
      error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  };
  process.on("uncaughtExceptionMonitor", onFatal);
  return () => {
    process.off("uncaughtExceptionMonitor", onFatal);
    for (const [stream, original] of originals) stream.write = original;
    log.close();
  };
}
