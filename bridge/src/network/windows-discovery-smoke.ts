import { createSocket } from "node:dgram";
import { createRequire } from "node:module";
import https from "node:https";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadBridgeRuntimeConfigFile } from "../runtime/runtime-config.ts";
import { defaultBridgeRuntimeConfigPath } from "../runtime/user-config-paths.ts";
import { windowsBridgeHostname } from "./bridge-hostname.ts";
import { readWindowsLanAddresses, startWindowsBridgeDiscovery } from "./windows-mdns.ts";

/** Real wire probe; never impersonates a Watch or consumes its replay counters. */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (process.platform !== "win32") throw new Error("This diagnostic is Windows-only");
  if (argv.some((argument) => argument !== "--stage")) throw new Error("Usage: bridge:wifi-smoke [--stage]");
  const config = await loadBridgeRuntimeConfigFile(defaultBridgeRuntimeConfigPath());
  const hostname = windowsBridgeHostname(config.hostId);
  const links = (await readWindowsLanAddresses()).filter((link) => link.family === "IPv4" && !link.internal);
  if (links.length === 0) throw new Error("No eligible physical IPv4 LAN interface");
  const require = createRequire(import.meta.url);
  const codec = createRequire(require.resolve("multicast-dns"))("dns-packet");
  const discovery = argv.includes("--stage") ? startWindowsBridgeDiscovery({
    hostId: config.hostId, port: config.port, networkReader: () => links,
    onStatus: (message) => console.log(message),
  }) : null;
  const clients = links.map(() => createSocket({ type: "udp4", reuseAddr: true }));
  const started = Date.now();
  try {
    await Promise.all(clients.map((client, index) => new Promise<void>((accept, reject) => {
      client.once("error", reject);
      client.bind(0, links[index]!.address, () => {
        try { client.setMulticastInterface(links[index]!.address); accept(); } catch (error) { reject(error); }
      });
    })));
    const answer = await new Promise<{ address: string; source: string; milliseconds: number }>((accept, reject) => {
      let done = false;
      const timeout = setTimeout(() => finish(new Error("No mDNS A answer within 10 seconds")), 10_000);
      const repeat = setInterval(send, 1_000);
      function finish(error?: Error, result?: { address: string; source: string; milliseconds: number }): void {
        if (done) return;
        done = true;
        clearTimeout(timeout); clearInterval(repeat);
        if (error) reject(error); else accept(result!);
      }
      function send(): void {
        if (done) return;
        const bytes = codec.encode({ type: "query", id: 19443, questions: [{ name: hostname, type: "A", class: "IN" }] });
        for (const client of clients) client.send(bytes, 5353, "224.0.0.251", (error) => { if (error) finish(error); });
      }
      for (const client of clients) {
        client.on("error", (error) => finish(error));
        client.on("message", (bytes, peer) => {
          if (done) return;
          let packet;
          try { packet = codec.decode(bytes); } catch { return; }
          for (const record of packet.answers || []) {
            if (packet.type === "response" && record.type === "A" && record.ttl > 0
              && record.name.toLowerCase() === hostname) {
              finish(undefined, { address: record.data, source: peer.address, milliseconds: Date.now() - started });
              return;
            }
          }
        });
      }
      send();
    });
    console.log(JSON.stringify({ check: "mdns", hostname, ...answer }));
    const tls = await new Promise<{ httpStatus: number | undefined; authorized: boolean }>((accept, reject) => {
      const request = https.get({ hostname: answer.address, port: config.port, path: "/v1/watch/exchange",
        ca: config.tlsCert, servername: "localhost", rejectUnauthorized: true, timeout: 5_000 }, (response) => {
        const authorized = response.socket.authorized === true;
        response.resume();
        response.once("end", () => accept({ httpStatus: response.statusCode, authorized }));
        response.once("error", reject);
      });
      request.once("error", reject);
      request.once("timeout", () => request.destroy(new Error("Pinned TLS probe timed out")));
    });
    console.log(JSON.stringify({ check: "pinned-tls", ...tls, expectedGetStatus: 404 }));
    if (!tls.authorized || tls.httpStatus !== 404) throw new Error("Pinned TLS or Bridge method routing check failed");
    console.log("LAN discovery/TLS passed; physical Watch acceptance NOT performed.");
  } finally {
    for (const client of clients) { try { client.close(); } catch { /* Already closed/unbound. */ } }
    await discovery?.close();
  }
}

if (import.meta.url === (process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "")) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : "Wi-Fi diagnostic failed"); process.exitCode = 1; });
}
