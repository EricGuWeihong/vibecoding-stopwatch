import { execFile } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { windowsBridgeHostname } from "./bridge-hostname.ts";

const GROUP = "224.0.0.251";
const MDNS_PORT = 5353;
const RECORD_TTL = 30;
const POLL_MS = 5_000;
const REFRESH_MS = 15_000;
const STATUS_MS = 30_000;
const CLOSE_MS = 250;
const MAX_LINKS = 8;
const INVENTORY_MS = 60_000;

export interface WindowsLanAddress {
  readonly name: string;
  readonly address: string;
  readonly netmask: string;
  readonly family: string | number;
  readonly internal: boolean;
  /** Required: adapter is verified physical, up, and not a tunnel. */
  readonly physical: boolean;
}

interface TimerHandle { unref?: () => void }
export interface WindowsDiscoveryTimers {
  setInterval(callback: () => void, milliseconds: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
  setTimeout(callback: () => void, milliseconds: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  now(): number;
}

export interface MdnsQuestion {
  name: string;
  type: string;
  class?: string;
  qu?: boolean;
}
export interface MdnsPacket {
  id?: number;
  questions?: MdnsQuestion[];
  answers?: { name: string; type: "A"; class: "IN"; ttl: number; flush: boolean; data: string }[];
}
export interface MdnsPeer { address: string; port: number; family?: string }
export interface WindowsMdnsTransport {
  on(event: string, listener: (...args: any[]) => void): this;
  respond(packet: MdnsPacket, destination: MdnsPeer, callback: (error?: Error | null) => void): void;
  destroy(callback: () => void): void;
}
export interface WindowsMdnsFactoryOptions {
  readonly interfaceName: string;
  readonly interfaceAddress: string;
}
export type WindowsMdnsFactory = (options: WindowsMdnsFactoryOptions) => WindowsMdnsTransport;
export type WindowsDiscoveryNetworkReader = (signal: AbortSignal) => readonly WindowsLanAddress[] | Promise<readonly WindowsLanAddress[]>;
export interface WindowsBridgeDiscoveryOptions {
  readonly hostId: string;
  /** Integration compatibility only: hostname A records do not advertise this port. */
  readonly port: number;
  readonly platform?: string;
  readonly onStatus?: (message: string) => void;
  readonly mdnsFactory?: WindowsMdnsFactory;
  readonly networkReader?: WindowsDiscoveryNetworkReader;
  readonly timers?: WindowsDiscoveryTimers;
}
export interface WindowsBridgeDiscovery {
  readonly hostname: string;
  close(): Promise<void>;
}

const realTimers: WindowsDiscoveryTimers = {
  setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  now: () => Date.now(),
};

/** Read-only registry metadata avoids the slow NetAdapter/CIM module import. */
export function windowsPhysicalAdapterInventoryScript(): string {
  return [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "$guid='{4d36e972-e325-11ce-bfc1-08002be10318}'",
    "$class=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Class\\'+$guid,$false)",
    "if (-not $class) { throw 'Network adapter inventory unavailable' }",
    "$rows=[System.Collections.Generic.List[object]]::new()",
    "try { foreach ($sub in $class.GetSubKeyNames()) {",
    "if ($sub -notmatch '^\\d{4}$') { continue }",
    "$adapter=$class.OpenSubKey($sub,$false)",
    "if (-not $adapter) { continue }",
    "try {",
    "$flags=[int]$adapter.GetValue('Characteristics',0)",
    "$id=[string]$adapter.GetValue('NetCfgInstanceId','')",
    "if (($flags -band 4) -ne 4 -or ($flags -band 3) -ne 0 -or $id -notmatch '^\\{[0-9a-fA-F-]{36}\\}$') { continue }",
    "$connection=[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Network\\'+$guid+'\\'+$id+'\\Connection',$false)",
    "if ($connection) { try {",
    "$name=[string]$connection.GetValue('Name','')",
    "$pnp=[string]$connection.GetValue('PnpInstanceID','')",
    "if ($name) { $rows.Add([pscustomobject]@{name=$name;characteristics=$flags;pnpInstanceId=$pnp}) }",
    "} finally { $connection.Close() } }",
    "} finally { $adapter.Close() }",
    "if ($rows.Count -gt 128) { throw 'Network adapter inventory too large' }",
    "} } finally { $class.Close() }",
    "foreach ($row in $rows) { [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($row.name))+'|'+$row.characteristics+'|'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($row.pnpInstanceId))) }",
  ].join("; ");
}

export function parseWindowsPhysicalAdapterInventory(snapshot: unknown): readonly string[] {
  if (!Array.isArray(snapshot) || snapshot.length > 128) throw new Error("invalid physical adapter snapshot");
  const names = new Set<string>();
  for (const candidate of snapshot) {
    if (!candidate || typeof candidate !== "object") throw new Error("invalid physical adapter metadata");
    const { name, characteristics, pnpInstanceId } = candidate;
    if (typeof name !== "string" || name.length > 256 || /[\x00-\x1f]/u.test(name)
      || !Number.isInteger(characteristics) || characteristics < 0 || characteristics > 0x7fffffff
      || typeof pnpInstanceId !== "string" || pnpInstanceId.length > 1024 || /[\x00-\x1f]/u.test(pnpInstanceId)) {
      throw new Error("invalid physical adapter metadata");
    }
    // NCF_PHYSICAL=4; exclude NCF_VIRTUAL=1 and SOFTWARE_ENUMERATED=2.
    // A hardware bus is also required: ROOT/SWD/VMBUS tunnels are not LAN NICs.
    if (name && (characteristics & 4) === 4 && (characteristics & 3) === 0
      && /^(?:PCI|USB|ACPI|SD|SDIO|PCMCIA|SCSI)\\/iu.test(pnpInstanceId)) names.add(name);
  }
  if (names.size > 64) throw new Error("invalid physical adapter inventory");
  return [...names];
}

export function parseWindowsPhysicalAdapterOutput(output: string): readonly string[] {
  if (output.length > 16_384) throw new Error("invalid physical adapter output");
  const decode = (value: string): string => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) throw new Error("invalid physical adapter encoding");
    const bytes = Buffer.from(value, "base64");
    if (bytes.toString("base64") !== value) throw new Error("invalid physical adapter encoding");
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("invalid physical adapter UTF-8"); }
  };
  const rows = output.trim() ? output.trim().split(/\r?\n/u) : [];
  return parseWindowsPhysicalAdapterInventory(rows.map((row) => {
    const fields = row.split("|");
    if (fields.length !== 3 || !/^\d{1,10}$/u.test(fields[1]!)) throw new Error("invalid physical adapter record");
    return { name: decode(fields[0]!), characteristics: Number(fields[1]), pnpInstanceId: decode(fields[2]!) };
  }));
}

/** One bounded read-only metadata refresh, never a five-second subprocess poll. */
async function readPhysicalAdapterNames(signal: AbortSignal): Promise<readonly string[]> {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const environment = { ...process.env };
  // Windows PS5 must rebuild its module path instead of inheriting PS7's paths.
  for (const name of Object.keys(environment)) if (name.toLowerCase() === "psmodulepath") delete environment[name];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      windowsPhysicalAdapterInventoryScript(),
    ], { windowsHide: true, timeout: 10_000, maxBuffer: 16_384, signal, env: environment }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
    child.stdin?.end();
  });
  if (signal.aborted) return [];
  return parseWindowsPhysicalAdapterOutput(stdout);
}

type WindowsInterfaceSnapshot = Readonly<Record<string, readonly Omit<WindowsLanAddress, "name" | "physical">[] | undefined>>;
export interface WindowsLanReaderDependencies {
  readonly interfaces?: () => WindowsInterfaceSnapshot;
  readonly physicalAdapterNames?: (signal: AbortSignal) => Promise<readonly string[]>;
  readonly now?: () => number;
}

/**
 * os.networkInterfaces() cannot distinguish a normal-looking VPN from a LAN.
 * Cache verified physical/up metadata for 60s; cheap OS address reads still occur
 * every 5s. Name changes invalidate the inventory. Failures are also cached for
 * 60s to avoid retrying expensive/denied PowerShell reads every five seconds.
 * No stale approval is used after a failed refresh. Concurrent reads share one
 * inventory request, and controller shutdown aborts its hidden subprocess.
 */
export function createWindowsLanReader(dependencies: WindowsLanReaderDependencies = {}): WindowsDiscoveryNetworkReader {
  const interfaces = dependencies.interfaces ?? networkInterfaces;
  const inventory = dependencies.physicalAdapterNames ?? readPhysicalAdapterNames;
  const now = dependencies.now ?? Date.now;
  let approved = new Set<string>();
  let fingerprint = "";
  let expires = -Infinity;
  let pending: Promise<void> | undefined;
  return async (signal) => {
    if (signal.aborted) return [];
    const snapshot = interfaces();
    const names = JSON.stringify(Object.keys(snapshot).sort());
    if (!pending && (names !== fingerprint || now() >= expires)) {
      fingerprint = names;
      expires = now() + INVENTORY_MS;
      approved = new Set();
      pending = Promise.resolve().then(async () => {
        const physical = await inventory(signal);
        if (!Array.isArray(physical) || physical.length > 64 || physical.some((name) => typeof name !== "string")) {
          throw new Error("invalid physical adapter inventory");
        }
        if (!signal.aborted) approved = new Set(physical);
        expires = now() + INVENTORY_MS;
      }).finally(() => { pending = undefined; });
    }
    if (pending) await pending;
    if (signal.aborted) return [];
    // The cold metadata read may take seconds: use the latest IPs, not old IPs.
    return Object.entries(interfaces()).flatMap(([name, addresses]) =>
      approved.has(name) ? (addresses || []).map((address) => ({ ...address, name, physical: true })) : []);
  };
}

const defaultLanReader = createWindowsLanReader();
/** Read-only probe seam; runtime creates a separate per-controller cache. */
export async function readWindowsLanAddresses(signal: AbortSignal = new AbortController().signal): Promise<readonly WindowsLanAddress[]> {
  return defaultLanReader(signal);
}

/**
 * multicast-dns 7.2.5 owns the DNS codec. Its default mode joins all adapters,
 * selects a default outgoing interface, and creates a referenced polling timer.
 * Disable that mode and supply these scoped sockets instead. Windows receives
 * multicast on a wildcard-bound socket; a separate address-bound socket ensures
 * QU/legacy replies have the right source address (setMulticastInterface affects
 * multicast only). Neither socket ever joins another link.
 */
class ScopedMdnsSocket extends EventEmitter {
  readonly multicast: Socket;
  readonly unicast: Socket;
  readonly address: string;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(address: string, socketFactory: typeof createSocket) {
    super();
    this.address = address;
    this.multicast = socketFactory({ type: "udp4", reuseAddr: true });
    try {
      this.unicast = socketFactory({ type: "udp4", reuseAddr: true });
    } catch (error) {
      this.multicast.on("error", () => {});
      try { this.multicast.close(); } catch { /* Not bound yet. */ }
      throw error;
    }
    for (const socket of [this.multicast, this.unicast]) {
      socket.on("error", (error) => {
        if (!this.closed) this.emit("error", Object.assign(new Error("mDNS socket failure"), {
          code: (error as NodeJS.ErrnoException).code || "ERR_SOCKET_DGRAM_FAILURE",
        }));
      });
      socket.on("close", () => {
        if (!this.closed) this.emit("error", Object.assign(new Error("mDNS socket unexpectedly closed"), { code: "ERR_SOCKET_DGRAM_FAILURE" }));
      });
      socket.on("message", (message, peer) => { if (!this.closed) this.emit("message", message, peer); });
      socket.unref();
    }
  }

  bind(port: number, _address: string, callback: () => void): void {
    let listening = 0;
    const ready = () => {
      if (this.closed || ++listening !== 2) return;
      try {
        this.multicast.addMembership(GROUP, this.address);
        this.multicast.setMulticastInterface(this.address);
        this.multicast.setMulticastTTL(255);
        // Winsock applies LOOP to reception: the local Windows resolver needs
        // to reach this publisher too. Responses are never treated as queries.
        this.multicast.setMulticastLoopback(true);
        this.emit("listening");
        callback();
      } catch (error) {
        this.emit("error", error);
      }
    };
    try {
      this.multicast.bind(port, "0.0.0.0", ready);
      this.unicast.bind(port, this.address, ready);
    } catch (error) { this.emit("error", error); }
  }

  send(message: Buffer, offset: number, length: number, port: number, address: string, callback: (error?: Error | null) => void): void {
    if (this.closed) { callback(new Error("mDNS socket closed")); return; }
    const socket = address === GROUP ? this.multicast : this.unicast;
    try { socket.send(message, offset, length, port, address, callback); }
    catch (error) { callback(error as Error); }
  }

  close(callback: () => void = () => {}): void {
    if (!this.closePromise) {
      this.closed = true;
      try { this.multicast.dropMembership(GROUP, this.address); } catch { /* Bind/join may have failed. */ }
      this.closePromise = Promise.all([this.multicast, this.unicast].map((socket) => new Promise<void>((resolve) => {
        try { socket.close(() => resolve()); } catch { resolve(); }
      }))).then(() => {});
    }
    void this.closePromise.then(callback).catch(() => {});
  }
}

/** socketFactory is a raw-socket seam for deterministic dependency/routing tests. */
export function createWindowsMdnsTransport(options: WindowsMdnsFactoryOptions, socketFactory: typeof createSocket = createSocket): WindowsMdnsTransport {
  // Lazy loading keeps dependency failures away from other platforms/offline LANs.
  const mdns = createRequire(import.meta.url)("multicast-dns") as (options: object) => WindowsMdnsTransport;
  const socket = new ScopedMdnsSocket(options.interfaceAddress, socketFactory);
  try {
    return mdns({ socket, type: "udp4", bind: "0.0.0.0", interface: options.interfaceAddress,
      port: MDNS_PORT, multicast: false, loopback: true, ttl: 255 });
  } catch (error) {
    socket.close();
    throw error;
  }
}

function ipv4(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/u.test(part) || Number(part) > 255)) return null;
  return parts.reduce((number, part) => ((number << 8) | Number(part)) >>> 0, 0);
}
interface LanLink extends WindowsLanAddress { readonly ip: number; readonly mask: number; readonly key: string }
function selectLinks(snapshot: readonly WindowsLanAddress[]): LanLink[] {
  const links = new Map<string, LanLink>();
  for (const address of [...snapshot].sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address))) {
    if (!address.physical || address.internal || (address.family !== "IPv4" && address.family !== 4)
      || /loopback|vpn|virtual|vethernet|\btap\b|\btun\b|wireguard|tailscale|zerotier|hamachi|tunnel/iu.test(address.name)) continue;
    const ip = ipv4(address.address);
    const mask = ipv4(address.netmask);
    if (ip === null || mask === null || (ip >>> 24) === 0 || (ip >>> 24) === 127 || (ip >>> 24) >= 224
      || (ip >>> 16) === 0xa9fe || mask === 0 || mask >= 0xfffffffe) continue;
    const inverse = (~mask) >>> 0;
    if ((inverse & (inverse + 1)) !== 0 || ((ip & inverse) >>> 0) === 0 || ((ip & inverse) >>> 0) === inverse) continue;
    // One primary address per physical link; do not create alias memberships.
    if (!links.has(address.name)) links.set(address.name, { ...address, ip, mask,
      key: JSON.stringify([address.name, address.address, address.netmask]) });
    if (links.size === MAX_LINKS) break;
  }
  return [...links.values()];
}
function isOnLink(peer: MdnsPeer, link: LanLink): boolean {
  const ip = ipv4(peer.address);
  return ip !== null && (ip >>> 24) !== 0 && (ip >>> 24) !== 127 && (ip >>> 24) < 224
    && ((ip & link.mask) >>> 0) === ((link.ip & link.mask) >>> 0)
    && ((ip & ~link.mask) >>> 0) !== 0 && ((ip & ~link.mask) >>> 0) !== ((~link.mask) >>> 0);
}

interface Publication {
  readonly link: LanLink;
  readonly transport: WindowsMdnsTransport;
  active: boolean;
  ready: boolean;
  published: boolean;
  lastPublished: number;
  readonly createdAt: number;
  retiring?: Promise<void>;
}

/**
 * A-only publisher: no TXT, credentials, pairing state, config writes, or SRV.
 * No ingress interface / hop-limit metadata exists in Node's dgram rinfo.
 * Source-subnet gating rejects off-link queries and overlapping-subnet ambiguity;
 * deployments with overlapping NIC subnets must use one LAN link for discovery.
 * Wire-level multicast/firewall/Windows routing acceptance is not an offline test.
 */
export function startWindowsBridgeDiscovery(options: WindowsBridgeDiscoveryOptions): WindowsBridgeDiscovery {
  const hostname = windowsBridgeHostname(options.hostId);
  if ((options.platform ?? process.platform) !== "win32") return { hostname, close: async () => {} };
  const timers = options.timers ?? realTimers;
  const factory = options.mdnsFactory ?? createWindowsMdnsTransport;
  const readNetwork = options.networkReader ?? createWindowsLanReader({ now: () => timers.now() });
  const abort = new AbortController();
  const publications = new Map<string, Publication>();
  const retiring = new Set<Promise<void>>();
  let links: LanLink[] = [];
  let closed = false;
  let reading = false;
  let lastStatus = "";
  let lastStatusAt = -Infinity;
  let closing: Promise<void> | undefined;

  function status(message: string): void {
    if (closed || message === lastStatus || timers.now() - lastStatusAt < STATUS_MS) return;
    lastStatus = message;
    lastStatusAt = timers.now();
    try { options.onStatus?.(`Windows mDNS: ${message}`); } catch { /* Logging cannot stop Bridge. */ }
  }
  function record(publication: Publication, ttl = RECORD_TTL, legacy = false): MdnsPacket {
    return { answers: [{ name: hostname, type: "A", class: "IN", ttl, flush: !legacy, data: publication.link.address }] };
  }
  // Even a faulty transport callback cannot leave shutdown/retirement hanging.
  function bounded(operation: (done: () => void) => void): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const timeout = timers.setTimeout(finish, CLOSE_MS);
      timeout.unref?.();
      function finish(): void {
        if (done) return;
        done = true;
        timers.clearTimeout(timeout);
        resolve();
      }
      try { operation(finish); } catch { finish(); }
    });
  }
  function retire(publication: Publication, goodbye: boolean): Promise<void> {
    if (publication.retiring) return publication.retiring;
    publication.active = false;
    const task = (async () => {
      if (goodbye && publication.ready && publication.published) {
        await bounded((done) => publication.transport.respond(record(publication, 0), { address: GROUP, port: MDNS_PORT }, done));
      }
      await bounded((done) => publication.transport.destroy(done));
    })();
    publication.retiring = task;
    retiring.add(task);
    void task.then(() => retiring.delete(task)).catch(() => retiring.delete(task));
    return task;
  }
  function failed(publication: Publication): void {
    if (closed || !publication.active) return;
    publications.delete(publication.link.key);
    void retire(publication, false);
    status("publication unavailable; retrying on next LAN poll");
  }
  function send(publication: Publication, packet: MdnsPacket, destination: MdnsPeer): void {
    if (closed || !publication.active || !publication.ready) return;
    try {
      publication.transport.respond(packet, destination, (error) => { if (error) failed(publication); });
    } catch { failed(publication); }
  }
  function announce(publication: Publication): void {
    if (!publication.active || !publication.ready || closed) return;
    publication.lastPublished = timers.now();
    publication.published = true;
    send(publication, record(publication), { address: GROUP, port: MDNS_PORT });
    if (publication.active) status(`publishing ${hostname} on eligible physical LAN links`);
  }
  function open(link: LanLink): void {
    let transport: WindowsMdnsTransport;
    try { transport = factory({ interfaceName: link.name, interfaceAddress: link.address }); }
    catch { status("publication unavailable; retrying on next LAN poll"); return; }
    const publication: Publication = { link, transport, active: true, ready: false, published: false, lastPublished: -Infinity, createdAt: timers.now() };
    publications.set(link.key, publication);
    // Retain handlers through destruction to absorb queued errors/ready/query events.
    transport.on("error", () => failed(publication));
    transport.on("warning", (error) => {
      // Malformed remote packets generate warnings too; never rebind on those.
      if (typeof error?.code === "string" && /^(?:E[A-Z0-9_]+|ERR_SOCKET_[A-Z0-9_]+)$/u.test(error.code)) failed(publication);
    });
    transport.on("ready", () => {
      if (closed || !publication.active) return;
      publication.ready = true;
      announce(publication);
    });
    transport.on("query", (packet: MdnsPacket, peer: MdnsPeer) => {
      if (closed || !publication.active || !publication.ready || !peer || !Number.isInteger(peer.port)
        || peer.port < 1 || peer.port > 65535 || (peer.family && peer.family !== "IPv4")) return;
      const sourceLinks = links.filter((candidate) => isOnLink(peer, candidate));
      if (sourceLinks.length !== 1 || sourceLinks[0]!.key !== link.key) return;
      // dns-packet 5.x converts QU class numbers to UNKNOWN_<number> and loses
      // q.qu. Interpret those decoded classes; all wire coding stays in the lib.
      const questions = (packet.questions || []).map((question) => {
        if (question.class === "UNKNOWN_32769") return { ...question, class: "IN", qu: true };
        if (question.class === "UNKNOWN_33023") return { ...question, class: "ANY", qu: true };
        return question;
      });
      const matching = questions.filter((question) =>
        typeof question.name === "string" && question.name.replace(/\.$/u, "").toLowerCase() === hostname
        && (question.type === "A" || question.type === "ANY") && (!question.class || question.class === "IN" || question.class === "ANY"));
      if (!matching.length) return;
      const legacy = peer.port !== MDNS_PORT;
      const response = record(publication, legacy ? 10 : RECORD_TTL, legacy);
      response.id = legacy ? (packet.id ?? 0) : 0;
      if (legacy) response.questions = matching;
      const unicast = legacy || matching.every((question) => question.qu);
      send(publication, response, unicast ? { address: peer.address, port: peer.port } : { address: GROUP, port: MDNS_PORT });
    });
  }
  async function poll(): Promise<void> {
    if (closed || reading) return;
    reading = true;
    try {
      const snapshot = await readNetwork(abort.signal);
      if (closed) return;
      links = selectLinks(snapshot);
    } catch {
      if (closed) return;
      links = [];
      status("LAN discovery unavailable; retrying on next poll");
    } finally { reading = false; }
    if (closed) return;
    const desired = new Set(links.map((link) => link.key));
    for (const [key, publication] of publications) {
      if (!desired.has(key)) { publications.delete(key); void retire(publication, true); }
    }
    if (!links.length) status("offline; waiting for an eligible physical LAN");
    for (const link of links) {
      const publication = publications.get(link.key);
      if (!publication) open(link);
      else if (!publication.ready && timers.now() - publication.createdAt >= POLL_MS) failed(publication);
      else if (timers.now() - publication.lastPublished >= REFRESH_MS) announce(publication);
    }
  }
  const pollTimer = timers.setInterval(() => { void poll().catch(() => status("LAN discovery unavailable; retrying on next poll")); }, POLL_MS);
  pollTimer.unref?.();
  void poll().catch(() => status("LAN discovery unavailable; retrying on next poll"));
  return {
    hostname,
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      abort.abort();
      timers.clearInterval(pollTimer);
      for (const publication of publications.values()) void retire(publication, true);
      publications.clear();
      links = [];
      closing = Promise.all([...retiring]).then(() => {});
      return closing;
    },
  };
}
