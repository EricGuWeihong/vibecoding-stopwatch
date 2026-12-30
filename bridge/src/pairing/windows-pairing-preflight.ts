import { probeWatchPairing, type PairingProbe } from "./pair-watch.ts";
import type { PairingRequestTransport } from "./usb-transport.ts";

export async function preflightWatchPairing(transport: PairingRequestTransport): Promise<PairingProbe> {
  return probeWatchPairing(transport);
}
