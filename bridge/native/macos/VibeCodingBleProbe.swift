import CoreBluetooth
import Foundation

private final class Probe: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    private let service = CBUUID(string: "7D2EA28A-F7BD-485A-BD9D-92AD6ECFE93E")
    private let request = CBUUID(string: "7D2EA28B-F7BD-485A-BD9D-92AD6ECFE93E")
    private let response = CBUUID(string: "7D2EA28C-F7BD-485A-BD9D-92AD6ECFE93E")
    private let expectedName: String
    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private(set) var finished = false
    private(set) var succeeded = false

    init(expectedName: String) {
        self.expectedName = expectedName
        super.init()
        central = CBCentralManager(delegate: self, queue: nil)
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard central.state == .poweredOn else {
            if central.state != .unknown && central.state != .resetting {
                fail("bluetooth-state-\(central.state.rawValue)")
            }
            return
        }
        central.scanForPeripherals(withServices: [service], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        print("{\"event\":\"scan-started\",\"name\":\"\(expectedName)\"}")
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let advertisedName = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name
        guard advertisedName == expectedName else { return }
        central.stopScan()
        self.peripheral = peripheral
        peripheral.delegate = self
        print("{\"event\":\"discovered\",\"name\":\"\(advertisedName ?? "")\",\"rssi\":\(RSSI)}")
        central.connect(peripheral)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        print("{\"event\":\"connected\",\"maximumWriteWithResponse\":\(peripheral.maximumWriteValueLength(for: .withResponse))}")
        peripheral.discoverServices([service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        fail("connect-failed: \(error?.localizedDescription ?? "unknown")")
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard error == nil, let target = peripheral.services?.first(where: { $0.uuid == service }) else {
            fail("service-discovery-failed: \(error?.localizedDescription ?? "missing service")")
            return
        }
        peripheral.discoverCharacteristics([request, response], for: target)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard error == nil,
              let requestCharacteristic = service.characteristics?.first(where: { $0.uuid == request }),
              let responseCharacteristic = service.characteristics?.first(where: { $0.uuid == response }),
              requestCharacteristic.properties.contains(.notify),
              responseCharacteristic.properties.contains(.write) else {
            fail("characteristic-contract-mismatch: \(error?.localizedDescription ?? "missing characteristic or property")")
            return
        }
        print("{\"event\":\"contract-ok\",\"request\":\"notify\",\"response\":\"write\"}")
        peripheral.setNotifyValue(true, for: requestCharacteristic)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard error == nil, characteristic.uuid == request, characteristic.isNotifying else {
            fail("subscribe-failed: \(error?.localizedDescription ?? "not notifying")")
            return
        }
        succeeded = true
        finished = true
        print("{\"event\":\"ready\"}")
    }

    func stopForTimeout() {
        if !finished { fail("timeout") }
    }

    private func fail(_ message: String) {
        guard !finished else { return }
        finished = true
        let escaped = message.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        print("{\"event\":\"error\",\"message\":\"\(escaped)\"}")
    }
}

@main
private enum VibeCodingBleProbe {
    static func main() {
        let expectedName = CommandLine.arguments.dropFirst().first ?? "VibeCoding-000001"
        let probe = Probe(expectedName: expectedName)
        let deadline = Date().addingTimeInterval(20)
        while !probe.finished && RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1)) && Date() < deadline {}
        probe.stopForTimeout()
        exit(probe.succeeded ? EXIT_SUCCESS : EXIT_FAILURE)
    }
}
