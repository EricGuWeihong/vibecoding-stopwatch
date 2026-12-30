import { NodeUsbPairingTransport, type PairingRequestTransport } from "./usb-transport.ts";

interface WindowsTransportModule {
  readonly WindowsUsbPairingTransport: {
    open(path: string): Promise<PairingRequestTransport>;
  };
}

export interface OpenUsbPairingTransportDependencies {
  readonly openNodeTransport?: (path: string) => Promise<PairingRequestTransport>;
  readonly loadWindowsTransport?: () => Promise<WindowsTransportModule>;
}

export async function openUsbPairingTransport(
  path: string,
  platform: NodeJS.Platform = process.platform,
  dependencies: OpenUsbPairingTransportDependencies = {},
): Promise<PairingRequestTransport> {
  if (platform === "win32") {
    const module = await (dependencies.loadWindowsTransport ?? (() => import("./windows-usb-transport.ts")))();
    return module.WindowsUsbPairingTransport.open(path);
  }
  return (dependencies.openNodeTransport ?? NodeUsbPairingTransport.open)(path);
}
