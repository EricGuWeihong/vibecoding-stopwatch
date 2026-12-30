import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const directory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(directory, "..", "..");
const port = Number(process.env.VIBECODING_DASHBOARD_PORT ?? "9415");

async function git(...args) {
  const { stdout } = await execFileAsync("git", args, { cwd: repository, windowsHide: true });
  return stdout.trim();
}

async function liveStatus() {
  // status.json is local and git-ignored; fall back to the checked-in example.
  const configured = JSON.parse(await readFile(join(directory, "status.json"), "utf8")
    .catch(() => readFile(join(directory, "status.example.json"), "utf8")));
  const [branch, head, upstream, porcelain, trackedNames, untrackedNames] = await Promise.all([
    git("branch", "--show-current"),
    git("rev-parse", "--short=12", "HEAD"),
    git("rev-parse", "--short=12", "origin/main").catch(() => "unavailable"),
    git("status", "--short"),
    git("diff", "--name-only"),
    git("ls-files", "--others", "--exclude-standard"),
  ]);
  const rows = porcelain ? porcelain.split(/\r?\n/u) : [];
  const changedNames = [...new Set(`${trackedNames}\n${untrackedNames}`.split(/\r?\n/u).filter(Boolean))];
  const activity = (await Promise.all(changedNames.map(async (path) => {
    try {
      const info = await stat(resolve(repository, path));
      return { path, modifiedAt: info.mtime.toISOString() };
    } catch { return null; }
  }))).filter(Boolean).sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt)).slice(0, 8);
  return {
    ...configured,
    liveAt: new Date().toISOString(),
    repository: {
      branch,
      head,
      upstream,
      changedFiles: rows.length,
      trackedChanges: rows.filter((line) => !line.startsWith("??")).length,
      untrackedFiles: rows.filter((line) => line.startsWith("??")).length,
      activity,
    },
    serverUptimeSeconds: Math.floor(process.uptime()),
  };
}

/**
 * Whether a request was addressed to this dashboard by its loopback name.
 *
 * Listening on 127.0.0.1 keeps other machines out, but not other web pages: a
 * page on any site can point a host name it controls at 127.0.0.1 and have the
 * browser send requests here as if they were same-origin (DNS rebinding). Such
 * a request carries that site's name in its Host header, so only the two names
 * this server is actually reached by are accepted.
 */
export function isLocalDashboardHost(host, listenPort) {
  return host === `127.0.0.1:${listenPort}` || host === `localhost:${listenPort}`;
}

export const server = createServer(async (request, response) => {
  if (!isLocalDashboardHost(request.headers.host, server.address()?.port ?? port)) {
    response.writeHead(421, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end("Misdirected request");
    return;
  }
  try {
    const pathname = new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname;
    if (pathname === "/api/status") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      response.end(JSON.stringify(await liveStatus()));
      return;
    }
    if (pathname === "/" || pathname === "/index.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(await readFile(join(directory, "index.html")));
      return;
    }
    if (pathname === "/favicon.ico") {
      response.writeHead(204, { "cache-control": "public, max-age=86400" });
      response.end();
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  } catch (error) {
    response.writeHead(500, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : "unknown error" }));
  }
});

// Listens only when run directly, so the handler can be imported and tested.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`Development dashboard: http://127.0.0.1:${port}\n`);
  });
}
