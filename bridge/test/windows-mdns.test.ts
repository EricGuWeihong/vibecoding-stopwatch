import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { createSocket } from "node:dgram";

import { createWindowsLanReader, createWindowsMdnsTransport, startWindowsBridgeDiscovery,
  parseWindowsPhysicalAdapterInventory, parseWindowsPhysicalAdapterOutput,
  windowsPhysicalAdapterInventoryScript } from "../src/network/windows-mdns.ts";
import type { MdnsPacket, MdnsPeer, WindowsBridgeDiscoveryOptions, WindowsDiscoveryTimers, WindowsLanAddress,
  WindowsMdnsFactoryOptions, WindowsMdnsTransport } from "../src/network/windows-mdns.ts";

const HOST = "vibecoding-desktop-example.local";
const GROUP: MdnsPeer = { address: "224.0.0.251", port: 5353 };
const PEER: MdnsPeer = { address: "192.168.1.20", port: 5353, family: "IPv4" };
const LAN: WindowsLanAddress = { name: "Wi-Fi", address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", internal: false, physical: true };
const OTHER: WindowsLanAddress = { ...LAN, name: "Ethernet", address: "10.20.30.5" };
const QUERY: MdnsPacket = { id: 0, questions: [{ name: HOST, type: "A", class: "IN" }] };
async function settle(): Promise<void> { for (let i = 0; i < 12; i++) await Promise.resolve(); }

class FakeTimers implements WindowsDiscoveryTimers {
  clock = 0;
  nextId = 0;
  handles: { id: number; unrefed: boolean; unref(): void }[] = [];
  tasks = new Map<number, { due: number; interval: number; callback: () => void }>();
  now(): number { return this.clock; }
  add(callback: () => void, milliseconds: number, interval: number) {
    const handle = { id: ++this.nextId, unrefed: false, unref() { this.unrefed = true; } };
    this.handles.push(handle);
    this.tasks.set(handle.id, { due: this.clock + milliseconds, interval, callback });
    return handle;
  }
  setInterval(callback: () => void, milliseconds: number) { return this.add(callback, milliseconds, milliseconds); }
  setTimeout(callback: () => void, milliseconds: number) { return this.add(callback, milliseconds, 0); }
  clearInterval(handle: { id: number }) { this.tasks.delete(handle.id); }
  clearTimeout(handle: { id: number }) { this.tasks.delete(handle.id); }
  async advance(milliseconds: number): Promise<void> {
    const end = this.clock + milliseconds;
    for (let iterations = 0; iterations < 1_000; iterations++) {
      const next = [...this.tasks].filter(([, task]) => task.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (!next) { this.clock = end; await settle(); return; }
      const [id, task] = next;
      this.clock = task.due;
      if (task.interval) task.due += task.interval;
      else this.tasks.delete(id);
      task.callback();
      await settle();
    }
    throw new Error("fake timer runaway");
  }
}

class FakeMdns extends EventEmitter implements WindowsMdnsTransport {
  readonly options: WindowsMdnsFactoryOptions;
  sent: { packet: MdnsPacket; destination: MdnsPeer }[] = [];
  events: string[] = [];
  destroyed = 0;
  sendError: Error | undefined;
  throwOnSend = false;
  stallSend = false;
  stallDestroy = false;
  callbacks: ((error?: Error | null) => void)[] = [];
  constructor(options: WindowsMdnsFactoryOptions) { super(); this.options = options; }
  respond(packet: MdnsPacket, destination: MdnsPeer, callback: (error?: Error | null) => void): void {
    if (this.throwOnSend) throw new Error("fake transport error with a secret");
    this.sent.push({ packet: structuredClone(packet), destination: structuredClone(destination) });
    this.events.push(`send:${packet.answers?.[0]?.ttl}`);
    this.callbacks.push(callback);
    if (!this.stallSend) callback(this.sendError);
  }
  destroy(callback: () => void): void {
    this.destroyed++;
    this.events.push("destroy");
    if (!this.stallDestroy) callback();
  }
}

function harness(overrides: Partial<WindowsBridgeDiscoveryOptions> = {}) {
  const timers = new FakeTimers();
  const transports: FakeMdns[] = [];
  const statuses: string[] = [];
  const state = { network: [LAN] as readonly WindowsLanAddress[], reads: 0, ready: true, factoryError: false, readerError: false };
  const controller = startWindowsBridgeDiscovery({
    hostId: "desktop-example", port: 9443, platform: "win32", timers,
    onStatus: (status) => statuses.push(status),
    networkReader: () => {
      state.reads++;
      if (state.readerError) throw new Error("secret reader failure");
      return state.network;
    },
    mdnsFactory: (options) => {
      if (state.factoryError) throw new Error("secret factory failure");
      const transport = new FakeMdns(options);
      transports.push(transport);
      queueMicrotask(() => { if (state.ready) transport.emit("ready"); });
      return transport;
    },
    ...overrides,
  });
  return { controller, timers, transports, statuses, state };
}

test("Windows publishes the exact stable A name with bounded TTL, cache flush, and unref polling", async () => {
  const h = harness();
  await settle();
  assert.equal(h.controller.hostname, HOST);
  assert.deepEqual(h.transports[0]!.options, { interfaceName: "Wi-Fi", interfaceAddress: LAN.address });
  assert.deepEqual(h.transports[0]!.sent, [{ packet: { answers: [
    { name: HOST, type: "A", class: "IN", ttl: 30, flush: true, data: LAN.address },
  ] }, destination: GROUP }]);
  assert.equal(h.timers.tasks.size, 1);
  assert.equal([...h.timers.tasks.values()][0]!.interval, 5000);
  assert.ok(h.timers.handles.every((handle) => handle.unrefed));
  await h.controller.close();
  assert.equal(h.timers.tasks.size, 0);
});

test("non-Windows is inert: never reads networks or creates sockets/timers/statuses", async () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    const never = () => { throw new Error("unexpected side effect"); };
    const controller = startWindowsBridgeDiscovery({ hostId: "desktop-example", port: 9443, platform,
      networkReader: never, mdnsFactory: never, onStatus: never,
      timers: { setInterval: never, setTimeout: never, clearInterval: never, clearTimeout: never, now: never },
    });
    assert.equal(controller.hostname, HOST);
    await controller.close();
    await controller.close();
  }
});

test("answers matching case-insensitive A/ANY names only, including the DNS root dot", async () => {
  const h = harness();
  await settle();
  const transport = h.transports[0]!;
  for (const type of ["A", "ANY"]) transport.emit("query", { questions: [{ name: HOST.toUpperCase() + ".", type }] }, PEER);
  assert.equal(transport.sent.length, 3);
  for (const questions of [
    [{ name: HOST + ".attacker.test", type: "A" }], [{ name: HOST, type: "AAAA" }],
    [{ name: "other.local", type: "ANY" }], [{ name: HOST, type: "A", class: "CH" }], [],
  ]) transport.emit("query", { questions }, PEER);
  assert.equal(transport.sent.length, 3);
  assert.deepEqual(transport.sent[1]!.destination, GROUP);
  await h.controller.close();
});

test("QU uses the source address/port; legacy unicast echoes ID/questions with TTL10 and no cache flush", async () => {
  const h = harness();
  await settle();
  const transport = h.transports[0]!;
  transport.emit("query", { questions: [{ name: HOST, type: "ANY", qu: true }] }, PEER);
  assert.deepEqual(transport.sent[1]!.destination, { address: PEER.address, port: 5353 });
  assert.equal(transport.sent[1]!.packet.id, 0);
  transport.emit("query", { ...QUERY, id: 42 }, { ...PEER, port: 40234 });
  assert.deepEqual(transport.sent[2]!.destination, { address: PEER.address, port: 40234 });
  assert.equal(transport.sent[2]!.packet.id, 42);
  assert.deepEqual(transport.sent[2]!.packet.questions, QUERY.questions);
  assert.equal(transport.sent[2]!.packet.answers![0]!.ttl, 10);
  assert.equal(transport.sent[2]!.packet.answers![0]!.flush, false);
  await h.controller.close();
});

test("selects only verified physical LAN IPv4; rejects internal, tunnel, APIPA, invalid and broadcast addresses", async () => {
  const h = harness();
  h.state.network = [
    { ...LAN, name: "Loopback", address: "127.0.0.1", internal: false },
    { ...LAN, name: "Internal", internal: true }, { ...LAN, name: "Unknown Ethernet VPN", physical: true },
    { ...LAN, name: "Normal-looking VPN", physical: false }, { ...LAN, name: "vEthernet (Default Switch)" },
    { ...LAN, name: "IPv6", family: "IPv6", address: "::1" }, { ...LAN, name: "IPv4 malformed", address: "192.168.1.999" },
    { ...LAN, name: "APIPA", address: "169.254.2.3", netmask: "255.255.0.0" },
    { ...LAN, name: "Multicast", address: "224.0.0.251" }, { ...LAN, name: "Broadcast", address: "192.168.1.255" },
    { ...LAN, name: "Network", address: "192.168.1.0" }, { ...LAN, name: "Unspecified", address: "0.0.0.0" },
    { ...LAN, name: "Bad mask", netmask: "255.0.255.0" }, { ...LAN, name: "Host route", netmask: "255.255.255.255" },
    { ...LAN, address: "192.168.1.6" }, LAN, { ...OTHER, family: 4 },
  ];
  await settle();
  // Initial read captured LAN before state changed; next poll exercises the snapshot.
  await h.timers.advance(5000);
  const active = h.transports.filter((transport) => !transport.destroyed);
  assert.deepEqual(active.map((transport) => transport.options).sort((a, b) => a.interfaceName.localeCompare(b.interfaceName)), [
    { interfaceName: "Ethernet", interfaceAddress: OTHER.address }, { interfaceName: "Wi-Fi", interfaceAddress: LAN.address },
  ]);
  await h.controller.close();
});

test("bounds interfaces and deduplicates multiple addresses on the same physical NIC", async () => {
  const h = harness();
  await settle();
  h.state.network = Array.from({ length: 20 }, (_, i) => ({ ...LAN, name: `Ethernet ${String(i).padStart(2, "0")}`, address: `10.${i}.0.2`, netmask: "255.255.0.0" }));
  await h.timers.advance(5000);
  assert.equal(h.transports.filter((transport) => !transport.destroyed).length, 8);
  await h.controller.close();
});

test("multi-NIC replies publish only that link's IP and reject off-link, loopback and malformed sources", async () => {
  const h = harness();
  await settle();
  h.state.network = [LAN, OTHER];
  await h.timers.advance(5000);
  for (const transport of h.transports) transport.emit("query", QUERY, PEER);
  const wifi = h.transports.find((transport) => transport.options.interfaceName === "Wi-Fi")!;
  const ethernet = h.transports.find((transport) => transport.options.interfaceName === "Ethernet")!;
  assert.equal(wifi.sent.length, 2);
  assert.equal(ethernet.sent.length, 1);
  for (const transport of h.transports) transport.emit("query", QUERY, { address: "10.20.30.20", port: 5353 });
  assert.equal(ethernet.sent.length, 2);
  assert.equal(ethernet.sent[1]!.packet.answers![0]!.data, OTHER.address);
  for (const address of ["127.0.0.1", "0.0.0.0", "192.168.1.255", "192.168.2.20", "224.0.0.251", "not-an-ip"]) {
    wifi.emit("query", QUERY, { address, port: 5353 });
  }
  wifi.emit("query", QUERY, { ...PEER, port: 0 });
  assert.equal(wifi.sent.length, 2);
  await h.controller.close();
});

test("overlapping physical NIC subnets fail closed instead of guessing the ingress interface", async () => {
  const h = harness();
  await settle();
  h.state.network = [LAN, { ...LAN, name: "Ethernet", address: "192.168.1.6" }];
  await h.timers.advance(5000);
  for (const transport of h.transports) transport.emit("query", QUERY, PEER);
  assert.ok(h.transports.every((transport) => transport.sent.length === 1));
  await h.controller.close();
});

test("IP/netmask changes say goodbye before retiring old sockets and rebind to current addresses", async () => {
  const h = harness();
  await settle();
  const old = h.transports[0]!;
  h.state.network = [{ ...LAN, address: "192.168.2.9" }];
  await h.timers.advance(5000);
  assert.deepEqual(old.events, ["send:30", "send:0", "destroy"]);
  assert.equal(old.sent[1]!.packet.answers![0]!.data, LAN.address);
  const current = h.transports[1]!;
  assert.equal(current.sent[0]!.packet.answers![0]!.data, "192.168.2.9");
  h.state.network = [{ ...LAN, address: "192.168.2.9", netmask: "255.255.0.0" }];
  await h.timers.advance(5000);
  assert.equal(current.destroyed, 1);
  assert.equal(h.transports.length, 3);
  old.emit("ready"); old.emit("query", QUERY, PEER); old.emit("error", new Error("late failure"));
  assert.equal(old.sent.length, 2);
  await h.controller.close();
});

test("offline/online transitions remove obsolete records and recover without changing the hostname", async () => {
  const h = harness();
  await settle();
  h.state.network = [];
  await h.timers.advance(5000);
  assert.equal(h.transports[0]!.destroyed, 1);
  assert.equal(h.transports[0]!.sent.at(-1)!.packet.answers![0]!.ttl, 0);
  await h.timers.advance(5000);
  assert.equal(h.transports.length, 1);
  h.state.network = [LAN];
  await h.timers.advance(5000);
  assert.equal(h.transports.length, 2);
  assert.equal(h.transports[1]!.sent[0]!.packet.answers![0]!.name, HOST);
  await h.controller.close();
});

test("refreshes TTL30 every 15 seconds, not on every five-second network poll", async () => {
  const h = harness();
  await settle();
  await h.timers.advance(10_000);
  assert.equal(h.transports[0]!.sent.length, 1);
  await h.timers.advance(5000);
  assert.equal(h.transports[0]!.sent.length, 2);
  await h.timers.advance(15_000);
  assert.equal(h.transports[0]!.sent.length, 3);
  assert.ok(h.transports[0]!.sent.every((send) => send.packet.answers![0]!.ttl === 30));
  await h.controller.close();
});

test("error events retire sockets, retry on the next poll, and absorb late events after close", async () => {
  const h = harness();
  await settle();
  const old = h.transports[0]!;
  old.emit("error", new Error("EADDRINUSE with a secret"));
  await settle();
  assert.equal(old.destroyed, 1);
  assert.equal(h.transports.length, 1);
  await h.timers.advance(4999);
  assert.equal(h.transports.length, 1);
  await h.timers.advance(1);
  assert.equal(h.transports.length, 2);
  await h.controller.close();
  for (const transport of h.transports) {
    transport.emit("error", new Error("late")); transport.emit("ready"); transport.emit("query", QUERY, PEER);
  }
  assert.equal(h.timers.tasks.size, 0);
});

test("malformed-packet warnings do not rebind, but coded socket warnings do", async () => {
  const h = harness();
  await settle();
  const old = h.transports[0]!;
  for (let i = 0; i < 50; i++) old.emit("warning", new RangeError("bad remote DNS packet"));
  assert.equal(old.destroyed, 0);
  old.emit("warning", Object.assign(new Error("adapter removed"), { code: "ENODEV" }));
  await settle();
  assert.equal(old.destroyed, 1);
  await h.timers.advance(5000);
  assert.equal(h.transports.length, 2);
  await h.controller.close();
});

test("send callback errors and synchronous throws are contained and retried", async () => {
  for (const synchronous of [false, true]) {
    const h = harness();
    await settle();
    const old = h.transports[0]!;
    old.throwOnSend = synchronous;
    old.sendError = new Error("failed send");
    old.emit("query", QUERY, PEER);
    await settle();
    assert.equal(old.destroyed, 1);
    await h.timers.advance(5000);
    assert.equal(h.transports.length, 2);
    await h.controller.close();
  }
});

test("never-ready bind attempts are retired within one poll, and retries are bounded", async () => {
  const h = harness();
  h.state.ready = false;
  await settle();
  assert.equal(h.transports[0]!.sent.length, 0);
  await h.timers.advance(5000);
  assert.equal(h.transports[0]!.destroyed, 1);
  h.state.ready = true;
  await h.timers.advance(5000);
  assert.equal(h.transports[1]!.sent.length, 1);
  await h.controller.close();
});

test("reader and factory failures are sanitized, contained and recover on a later poll", async () => {
  const h = harness();
  await settle();
  h.state.readerError = true;
  await h.timers.advance(5000);
  assert.equal(h.transports[0]!.destroyed, 1);
  h.state.readerError = false; h.state.factoryError = true;
  await h.timers.advance(5000);
  assert.equal(h.transports.length, 1);
  h.state.factoryError = false;
  await h.timers.advance(5000);
  assert.equal(h.transports.length, 2);
  assert.doesNotMatch(h.statuses.join("\n"), /secret/iu);
  await h.controller.close();
});

test("close aborts an in-flight network read, cancels polls, and never opens late sockets", async () => {
  let complete: (addresses: readonly WindowsLanAddress[]) => void = () => {};
  let signal: AbortSignal | undefined;
  const pending = new Promise<readonly WindowsLanAddress[]>((resolve) => { complete = resolve; });
  const h = harness({ networkReader: (input) => { signal = input; return pending; } });
  await settle();
  const stalePoll = [...h.timers.tasks.values()][0]!.callback;
  await h.controller.close();
  assert.equal(signal!.aborted, true);
  complete([LAN]);
  stalePoll();
  await settle();
  assert.equal(h.transports.length, 0);
  assert.equal(h.timers.tasks.size, 0);
});

test("network reads are serialized even when multiple poll deadlines pass", async () => {
  let complete: (addresses: readonly WindowsLanAddress[]) => void = () => {};
  let reads = 0;
  const h = harness({ networkReader: () => { reads++; return new Promise((resolve) => { complete = resolve; }); } });
  await h.timers.advance(15_000);
  assert.equal(reads, 1);
  complete([LAN]);
  await settle();
  assert.equal(h.transports.length, 1);
  await h.controller.close();
});

test("close is idempotent, emits its sole goodbye before destruction, and releases all timers", async () => {
  const h = harness();
  await settle();
  const transport = h.transports[0]!;
  const first = h.controller.close();
  const second = h.controller.close();
  assert.equal(first, second);
  await first;
  assert.deepEqual(transport.events, ["send:30", "send:0", "destroy"]);
  for (const callback of transport.callbacks) callback(new Error("late callback"));
  await h.timers.advance(60_000);
  assert.equal(transport.sent.length, 2);
  assert.equal(h.timers.tasks.size, 0);
  assert.ok(h.timers.handles.every((handle) => handle.unrefed));
});

test("missing goodbye/destroy callbacks cannot hang close and leave no timeout handles behind", async () => {
  const h = harness();
  await settle();
  const transport = h.transports[0]!;
  transport.stallSend = true; transport.stallDestroy = true;
  const closing = h.controller.close();
  await h.timers.advance(250);
  assert.equal(transport.destroyed, 1);
  await h.timers.advance(250);
  await closing;
  assert.equal(h.timers.tasks.size, 0);
});

test("status messages are globally rate-limited, deduplicated and safe if the logger throws", async () => {
  const h = harness();
  await settle();
  for (let i = 0; i < 24; i++) {
    h.state.network = i % 2 ? [LAN] : [];
    await h.timers.advance(5000);
  }
  assert.ok(h.statuses.length <= 5);
  await h.controller.close();
  const throwing = harness({ onStatus: () => { throw new Error("logger failed"); } });
  await settle();
  assert.equal(throwing.transports[0]!.sent.length, 1);
  await throwing.controller.close();
});

test("publication contains no keys, port, configuration or device data; implementation performs no config writes", async () => {
  const h = harness(Object.assign({}, { tlsKey: "PRIVATE-KEY-SENTINEL", deviceKey: "DEVICE-KEY-SENTINEL", configPath: "SECRET-PATH-SENTINEL" }));
  await settle();
  h.transports[0]!.emit("query", QUERY, PEER);
  assert.doesNotMatch(JSON.stringify(h.transports[0]!.sent), /SENTINEL|9443|TXT|SRV/u);
  const source = await readFile(new URL("../src/network/windows-mdns.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /node:fs|writeFile|appendFile|Set-Content|Set-NetAdapter|Set-NetIPAddress|New-Item|restart/iu);
  assert.match(source, /Registry\]::LocalMachine\.OpenSubKey/u);
  assert.doesNotMatch(source, /Get-NetAdapter -Physical/u);
  assert.match(source, /child\.stdin\?\.end\(\)/u);
  assert.match(source, /windowsHide: true, timeout: 10_000, maxBuffer: 16_384, signal, env: environment/u);
  assert.match(source, /name\.toLowerCase\(\) === "psmodulepath"/u);
  await h.controller.close();
});

class FakeRawSocket extends EventEmitter {
  bound: { port: number; address: string } | undefined;
  memberships: [string, string][] = [];
  outgoing: string | undefined;
  ttl: number | undefined;
  loopback: boolean | undefined;
  unrefed = false;
  closes = 0;
  sendThrows = false;
  sent: { data: Buffer; port: number; address: string }[] = [];
  unref() { this.unrefed = true; return this; }
  bind(port: number, address: string, callback: () => void) {
    this.bound = { port, address };
    queueMicrotask(() => { this.emit("listening"); callback(); });
  }
  addMembership(group: string, address: string) { this.memberships.push([group, address]); }
  dropMembership(group: string, address: string) { this.memberships = this.memberships.filter(([g, a]) => g !== group || a !== address); }
  setMulticastInterface(address: string) { this.outgoing = address; }
  setMulticastTTL(ttl: number) { this.ttl = ttl; }
  setMulticastLoopback(enabled: boolean) { this.loopback = enabled; }
  send(data: Buffer, offset: number, length: number, port: number, address: string, callback: (error?: Error | null) => void) {
    if (this.sendThrows) throw new Error("fake raw socket send failure");
    this.sent.push({ data: Buffer.from(data.subarray(offset, offset + length)), port, address });
    callback(null);
  }
  close(callback: () => void = () => {}) { this.closes++; this.emit("close"); queueMicrotask(callback); }
}

test("real multicast-dns codec with fake raw sockets sets per-link scope and routes multicast/QU correctly", async () => {
  const require = createRequire(import.meta.url);
  const codec = createRequire(require.resolve("multicast-dns"))("dns-packet");
  const sockets: FakeRawSocket[] = [];
  const timers = new FakeTimers();
  const socketFactory = (() => { const socket = new FakeRawSocket(); sockets.push(socket); return socket; }) as unknown as typeof createSocket;
  const controller = startWindowsBridgeDiscovery({ hostId: "desktop-example", port: 9443, platform: "win32", timers,
    networkReader: () => [LAN, OTHER], mdnsFactory: (options) => createWindowsMdnsTransport(options, socketFactory),
  });
  await nextTurn();
  assert.equal(sockets.length, 4);
  for (let i = 0; i < 4; i += 2) {
    const multicast = sockets[i]!; const unicast = sockets[i + 1]!;
    assert.deepEqual(multicast.bound, { port: 5353, address: "0.0.0.0" });
    assert.equal(unicast.bound!.port, 5353);
    assert.deepEqual(multicast.memberships, [[GROUP.address, unicast.bound!.address]]);
    assert.equal(multicast.outgoing, unicast.bound!.address);
    assert.equal(multicast.ttl, 255);
    assert.equal(multicast.loopback, true);
    assert.ok(multicast.unrefed && unicast.unrefed);
    assert.equal(codec.decode(multicast.sent[0]!.data).answers[0].data, unicast.bound!.address);
    assert.equal(unicast.sent.length, 0);
  }
  const wifiMulticast = sockets.find((socket) => socket.outgoing === LAN.address)!;
  const wifiUnicast = sockets.find((socket) => socket.bound!.address === LAN.address)!;
  const ethernetMulticast = sockets.find((socket) => socket.outgoing === OTHER.address)!;
  const query = codec.encode({ type: "query", questions: [{ name: HOST, type: "A", class: "IN", qu: true }] });
  // This pinned codec cannot encode q.qu either: set QU in the test wire fixture.
  query.writeUInt16BE(0x8001, query.length - 2);
  for (const socket of sockets) socket.emit("message", query, PEER);
  await nextTurn();
  // Duplicate deliveries on the same link are harmless; never send via Ethernet.
  assert.ok(wifiUnicast.sent.length >= 1);
  assert.ok(wifiUnicast.sent.every((send) => send.address === PEER.address && send.port === PEER.port));
  assert.equal(ethernetMulticast.sent.length, 1);
  wifiMulticast.emit("message", Buffer.from([0]), PEER); // Decoder warning is not a socket fault.
  await nextTurn();
  assert.equal(wifiMulticast.closes, 0);
  const closing = controller.close();
  await nextTurn();
  await closing;
  assert.ok(sockets.every((socket) => socket.closes === 1 && socket.memberships.length === 0));
  assert.equal(timers.tasks.size, 0);
  for (const socket of sockets) socket.emit("error", new Error("late raw error"));
});

test("physical inventory is cached for 60s while five-second IP changes stay cheap", async () => {
  let clock = 0; let inventories = 0; let addresses = [LAN];
  const signal = new AbortController().signal;
  const reader = createWindowsLanReader({ now: () => clock, interfaces: () => ({ "Wi-Fi": addresses }),
    physicalAdapterNames: async () => { inventories++; return ["Wi-Fi"]; },
  });
  assert.equal((await reader(signal))[0]!.address, LAN.address);
  for (let i = 1; i < 12; i++) {
    clock = i * 5000;
    addresses = [{ ...LAN, address: `192.168.1.${i + 10}` }];
    assert.equal((await reader(signal))[0]!.address, addresses[0]!.address);
  }
  assert.equal(inventories, 1);
  clock = 60_000;
  await reader(signal);
  assert.equal(inventories, 2);
});

test("read-only registry inventory accepts hardware NICs but rejects virtual/software/tunnel records", () => {
  const physical = { name: "WLAN", characteristics: 132, pnpInstanceId: "PCI\\VEN_TEST\\DEVICE" };
  assert.deepEqual(parseWindowsPhysicalAdapterInventory([
    physical, physical,
    { ...physical, name: "USB Ethernet", pnpInstanceId: "USB\\VID_TEST\\DEVICE" },
    { ...physical, name: "Virtual", characteristics: 133 },
    { ...physical, name: "Software", characteristics: 134 },
    { ...physical, name: "Root tunnel", pnpInstanceId: "ROOT\\NET\\DEVICE" },
    { ...physical, name: "Hyper-V", pnpInstanceId: "VMBUS\\DEVICE" },
    { ...physical, name: "Missing physical flag", characteristics: 128 },
  ]), ["WLAN", "USB Ethernet"]);
});

test("physical metadata parsing is bounded and malformed records fail closed", () => {
  const physical = { name: "WLAN", characteristics: 132, pnpInstanceId: "PCI\\DEVICE" };
  assert.deepEqual(parseWindowsPhysicalAdapterInventory([]), []);
  for (const invalid of [null, {}, new Array(129).fill(physical), [null],
    [{ ...physical, name: "WLAN\nspoof" }], [{ ...physical, characteristics: "132" }],
    [{ ...physical, pnpInstanceId: 42 }]]) {
    assert.throws(() => parseWindowsPhysicalAdapterInventory(invalid), /invalid physical adapter/u);
  }
});

test("physical inventory script opens registry keys read-only, closes them and never changes system policy", () => {
  const script = windowsPhysicalAdapterInventoryScript();
  assert.equal((script.match(/OpenSubKey\(/gu) || []).length, 3);
  assert.equal((script.match(/,\$false\)/gu) || []).length, 3);
  assert.doesNotMatch(script, /Get-NetAdapter|SetValue|CreateSubKey|DeleteSubKey|ExecutionPolicy|Add-Type/u);
  assert.match(script, /\$class\.Close\(\)/u);
  assert.match(script, /\$adapter\.Close\(\)/u);
  assert.match(script, /\$connection\.Close\(\)/u);
  assert.doesNotMatch(script, /ConvertTo-Json/u);
});

test("module-free physical inventory preserves UTF-8 names and rejects invalid wire fields", () => {
  const encode = (value: string) => Buffer.from(value, "utf8").toString("base64");
  const line = `${encode("无线局域网")}|132|${encode("PCI\\DEVICE")}`;
  assert.deepEqual(parseWindowsPhysicalAdapterOutput(line + "\r\n"), ["无线局域网"]);
  assert.deepEqual(parseWindowsPhysicalAdapterOutput(""), []);
  for (const invalid of ["garbage", "?|132|UElD", "YQ|132|UElD", "YQ==|oops|UElD",
    "/w==|132|UElD", "x".repeat(16_385)]) {
    assert.throws(() => parseWindowsPhysicalAdapterOutput(invalid), /invalid physical adapter/u);
  }
});

test("interface-name changes refresh physical metadata, and normal-looking VPNs remain excluded", async () => {
  let inventories = 0;
  let snapshot = { "Wi-Fi": [LAN] } as Record<string, WindowsLanAddress[]>;
  const signal = new AbortController().signal;
  const reader = createWindowsLanReader({ now: () => 0, interfaces: () => snapshot,
    physicalAdapterNames: async () => { inventories++; return ["Wi-Fi", "Ethernet"]; },
  });
  assert.equal((await reader(signal)).length, 1);
  snapshot = { "Wi-Fi": [LAN], "Ethernet": [OTHER], "Looks normal": [{ ...LAN, name: "Looks normal" }] };
  const selected = await reader(signal);
  assert.equal(inventories, 2);
  assert.deepEqual(selected.map((address) => address.name).sort(), ["Ethernet", "Wi-Fi"]);
  snapshot = { "Wi-Fi": [LAN] };
  await reader(signal);
  assert.equal(inventories, 3);
});

test("physical inventory readers are serialized and use fresh IPs after a slow cold lookup", async () => {
  let inventories = 0; let addresses = [LAN];
  let complete: (names: readonly string[]) => void = () => {};
  const pending = new Promise<readonly string[]>((resolve) => { complete = resolve; });
  const signal = new AbortController().signal;
  const reader = createWindowsLanReader({ interfaces: () => ({ "Wi-Fi": addresses }),
    physicalAdapterNames: async () => { inventories++; return pending; },
  });
  const first = reader(signal); const second = reader(signal);
  await settle();
  assert.equal(inventories, 1);
  addresses = [{ ...LAN, address: "192.168.1.99" }];
  complete(["Wi-Fi"]);
  assert.equal((await first)[0]!.address, "192.168.1.99");
  assert.equal((await second)[0]!.address, "192.168.1.99");
});

test("failed physical inventory refresh fails closed and caches failures to prevent expensive five-second retries", async () => {
  let clock = 0; let inventories = 0; let denied = false;
  const signal = new AbortController().signal;
  const reader = createWindowsLanReader({ now: () => clock, interfaces: () => ({ "Wi-Fi": [LAN] }),
    physicalAdapterNames: async () => { inventories++; if (denied) throw new Error("access denied"); return ["Wi-Fi"]; },
  });
  assert.equal((await reader(signal)).length, 1);
  clock = 60_000; denied = true;
  await assert.rejects(reader(signal), /access denied/u);
  for (let i = 1; i < 12; i++) { clock = 60_000 + i * 5000; assert.deepEqual(await reader(signal), []); }
  assert.equal(inventories, 2);
  denied = false; clock = 120_000;
  assert.equal((await reader(signal)).length, 1);
  assert.equal(inventories, 3);
});

test("aborting a pending physical inventory prevents late approvals and invokes no further inventory reads", async () => {
  const abort = new AbortController();
  let complete: (names: readonly string[]) => void = () => {}; let reads = 0;
  const pending = new Promise<readonly string[]>((resolve) => { complete = resolve; });
  const reader = createWindowsLanReader({ interfaces: () => ({ "Wi-Fi": [LAN] }),
    physicalAdapterNames: async () => { reads++; return pending; },
  });
  const reading = reader(abort.signal);
  await settle();
  abort.abort(); complete(["Wi-Fi"]);
  assert.deepEqual(await reading, []);
  assert.deepEqual(await reader(abort.signal), []);
  assert.equal(reads, 1);
});

test("real dependency/raw adapter contains asynchronous send throws and generic socket errors", async () => {
  const sockets: FakeRawSocket[] = [];
  const timers = new FakeTimers();
  const socketFactory = (() => { const socket = new FakeRawSocket(); sockets.push(socket); return socket; }) as unknown as typeof createSocket;
  const controller = startWindowsBridgeDiscovery({ hostId: "desktop-example", port: 9443, platform: "win32", timers,
    networkReader: () => [LAN], mdnsFactory: (options) => createWindowsMdnsTransport(options, socketFactory),
  });
  await nextTurn();
  sockets[0]!.sendThrows = true;
  await timers.advance(15_000);
  await nextTurn();
  assert.equal(sockets[0]!.closes, 1);
  await timers.advance(5000);
  await nextTurn();
  assert.equal(sockets.length, 4);
  sockets[2]!.emit("error", new Error("generic raw socket error without code"));
  await nextTurn();
  assert.equal(sockets[2]!.closes, 1);
  const closing = controller.close();
  await nextTurn();
  await closing;
  assert.equal(timers.tasks.size, 0);
});
