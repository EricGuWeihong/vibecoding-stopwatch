using System.Text.Json;
using System.Text.RegularExpressions;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Foundation;
using Windows.Storage.Streams;

const int MaximumControlLineBytes = 4096;
const int MaximumFrameBytes = 512;
Guid serviceUuid = Guid.Parse("7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e");
Guid requestUuid = Guid.Parse("7d2ea28b-f7bd-485a-bd9d-92ad6ecfe93e");
Guid responseUuid = Guid.Parse("7d2ea28c-f7bd-485a-bd9d-92ad6ecfe93e");

static void Emit(object value)
{
    string line = JsonSerializer.Serialize(value);
    if (System.Text.Encoding.UTF8.GetByteCount(line) > MaximumControlLineBytes) Environment.Exit(1);
    Console.Out.WriteLine(line);
    Console.Out.Flush();
}

static void Fail(string message)
{
    Emit(new { @event = "error", message = message.Replace('\r', ' ').Replace('\n', ' ')[..Math.Min(message.Length, 240)] });
    Environment.Exit(1);
}

static async Task<BluetoothLEDevice?> FindDeviceAsync(string expectedName, CancellationToken cancellationToken)
{
    TaskCompletionSource<(ulong Address, BluetoothAddressType AddressType)> found = new(
        TaskCreationOptions.RunContinuationsAsynchronously);
    BluetoothLEAdvertisementWatcher watcher = new()
    {
        ScanningMode = BluetoothLEScanningMode.Active,
    };
    TypedEventHandler<BluetoothLEAdvertisementWatcher, BluetoothLEAdvertisementReceivedEventArgs> received =
        (_, eventArgs) =>
        {
            if (eventArgs.IsConnectable && eventArgs.Advertisement.LocalName == expectedName)
                found.TrySetResult((eventArgs.BluetoothAddress, eventArgs.BluetoothAddressType));
        };
    using CancellationTokenRegistration cancellation = cancellationToken.Register(
        () => found.TrySetCanceled(cancellationToken));
    watcher.Received += received;
    try
    {
        watcher.Start();
        (ulong address, BluetoothAddressType addressType) = await found.Task;
        return await BluetoothLEDevice.FromBluetoothAddressAsync(address, addressType);
    }
    catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
    {
        return null;
    }
    finally
    {
        watcher.Received -= received;
        watcher.Stop();
    }
}

if (args.Length != 1 || !Regex.IsMatch(args[0], @"\AVibeCoding-[0-9A-F]{6}\z", RegexOptions.CultureInvariant))
    Fail("usage: helper EXPECTED_DEVICE_NAME");
string expectedName = args[0];
GattCharacteristic? requestCharacteristic = null;
GattCharacteristic? responseCharacteristic = null;
BluetoothLEDevice? device = null;
GattDeviceService? service = null;
ushort maxFrameBytes = 20;
using CancellationTokenSource discoveryTimeout = new(TimeSpan.FromSeconds(15));
device = await FindDeviceAsync(expectedName, discoveryTimeout.Token);
if (device is null) Fail("device-discovery-timed-out");
device.ConnectionStatusChanged += (_, _) =>
{
    if (device.ConnectionStatus == BluetoothConnectionStatus.Disconnected)
    {
        Emit(new { @event = "disconnected" });
        Environment.Exit(1);
    }
};
GattDeviceServicesResult services = await device.GetGattServicesForUuidAsync(serviceUuid, BluetoothCacheMode.Uncached);
if (services.Status != GattCommunicationStatus.Success || services.Services.Count != 1) Fail("service-discovery-failed");
service = services.Services[0];
GattCharacteristicsResult requestResult = await service.GetCharacteristicsForUuidAsync(requestUuid, BluetoothCacheMode.Uncached);
GattCharacteristicsResult responseResult = await service.GetCharacteristicsForUuidAsync(responseUuid, BluetoothCacheMode.Uncached);
if (requestResult.Status != GattCommunicationStatus.Success || requestResult.Characteristics.Count != 1 ||
    responseResult.Status != GattCommunicationStatus.Success || responseResult.Characteristics.Count != 1)
    Fail("characteristic-discovery-failed");
requestCharacteristic = requestResult.Characteristics[0];
responseCharacteristic = responseResult.Characteristics[0];
if (!requestCharacteristic.CharacteristicProperties.HasFlag(GattCharacteristicProperties.Notify) ||
    !responseCharacteristic.CharacteristicProperties.HasFlag(GattCharacteristicProperties.Write))
    Fail("characteristic-contract-mismatch");
maxFrameBytes = (ushort)Math.Min(MaximumFrameBytes, Math.Max(0, service.Session.MaxPduSize - 3));
if (maxFrameBytes < 20) Fail("negotiated-write-limit-too-small");

requestCharacteristic.ValueChanged += (_, eventArgs) =>
{
    CryptographicBuffer.CopyToByteArray(eventArgs.CharacteristicValue, out byte[] frame);
    if (frame.Length == 0 || frame.Length > maxFrameBytes) Fail("notification-invalid");
    Emit(new { @event = "frame", data = Convert.ToBase64String(frame) });
};
GattWriteResult subscribed = await requestCharacteristic.WriteClientCharacteristicConfigurationDescriptorWithResultAsync(
    GattClientCharacteristicConfigurationDescriptorValue.Notify);
if (subscribed.Status != GattCommunicationStatus.Success) Fail("subscribe-failed");
service.Session.MaintainConnection = true;
Emit(new { @event = "ready", maxFrameBytes });

string? line;
while ((line = await Console.In.ReadLineAsync()) is not null)
{
    if (System.Text.Encoding.UTF8.GetByteCount(line) == 0 ||
        System.Text.Encoding.UTF8.GetByteCount(line) > MaximumControlLineBytes) Fail("invalid-write-command");
    int id = 0;
    try
    {
        using JsonDocument document = JsonDocument.Parse(line);
        JsonElement root = document.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 3 ||
            root.GetProperty("command").GetString() != "write" ||
            !root.GetProperty("id").TryGetInt32(out id) || id <= 0) throw new JsonException();
        byte[] frame = Convert.FromBase64String(root.GetProperty("data").GetString() ?? "");
        if (frame.Length == 0 || frame.Length > maxFrameBytes) throw new JsonException();
        using DataWriter writer = new();
        writer.WriteBytes(frame);
        GattWriteResult result = await responseCharacteristic.WriteValueWithResultAsync(
            writer.DetachBuffer(), GattWriteOption.WriteWithResponse);
        if (result.Status == GattCommunicationStatus.Success) Emit(new { @event = "write", id, ok = true });
        else Emit(new { @event = "write", id, ok = false, error = $"gatt-{result.Status}" });
    }
    catch (Exception error) when (error is JsonException or FormatException or KeyNotFoundException)
    {
        if (id > 0) Emit(new { @event = "write", id, ok = false, error = "invalid-write-command" });
        else Fail("invalid-write-command");
    }
}

await requestCharacteristic.WriteClientCharacteristicConfigurationDescriptorAsync(
    GattClientCharacteristicConfigurationDescriptorValue.None);
service.Dispose();
device.Dispose();
