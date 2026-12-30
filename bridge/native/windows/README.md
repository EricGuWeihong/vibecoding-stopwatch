# Windows BLE helper

`VibeCodingBleHelper` is a current-user Windows 11 GATT Central. It implements the same newline-delimited
JSON helper protocol as the macOS CoreBluetooth helper and uses Microsoft's documented Desktop WinRT
`Windows.Devices.Bluetooth.GenericAttributeProfile` APIs.

The source builds as a self-contained `win-x64` or `win-arm64` console executable; no machine-wide runtime
or administrator account is required. The included MSIX manifest declares the required `bluetooth`
capability. Whether the organisation's policy permits current-user package registration and Bluetooth consent is
a Windows HIL gate: do not silently fall back to an undocumented API or elevate privileges.

Build on Windows with an installed .NET 8 SDK:

```powershell
dotnet publish .\VibeCodingBleHelper\VibeCodingBleHelper.csproj -c Release -r win-x64 --self-contained true
```

Register the published `VibeCodingBleHelper.exe` with `pnpm bridge:ble-helper-config -- --helper <absolute path>`
(see [bridge/README.md](../../README.md#ble)). The native project cannot be compiled or executed on macOS; its
source/contract is covered by the shared Node helper protocol tests. Validation scope: see
[SECURITY.md](../../../SECURITY.md).
