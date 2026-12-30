import CoreBluetooth
import Foundation

private let serviceUUID = CBUUID(string: "7D2EA28A-F7BD-485A-BD9D-92AD6ECFE93E")
private let requestUUID = CBUUID(string: "7D2EA28B-F7BD-485A-BD9D-92AD6ECFE93E")
private let responseUUID = CBUUID(string: "7D2EA28C-F7BD-485A-BD9D-92AD6ECFE93E")
private let maximumControlLineBytes = 4096
private let maximumFrameBytes = 512

private func emit(_ object: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(object),
          let bytes = try? JSONSerialization.data(withJSONObject: object),
          bytes.count <= maximumControlLineBytes else { exit(EXIT_FAILURE) }
    FileHandle.standardOutput.write(bytes)
    FileHandle.standardOutput.write(Data([0x0a]))
}

private func fail(_ message: String) -> Never {
    let bounded = String(message.prefix(240)).replacingOccurrences(of: "\n", with: " ")
    emit(["event": "error", "message": bounded])
    exit(EXIT_FAILURE)
}

private struct WriteCommand {
    let id: Int
    let frame: Data
}

private final class BleHelper: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    private let expectedName: String
    private var central: CBCentralManager!
    private var peripheral: CBPeripheral?
    private var requestCharacteristic: CBCharacteristic?
    private var responseCharacteristic: CBCharacteristic?
    private var pendingWrite: WriteCommand?
    private var inputBuffer = Data()
    private var ready = false
    private var maxFrameBytes = 20

    init(expectedName: String) {
        self.expectedName = expectedName
        super.init()
        central = CBCentralManager(delegate: self, queue: .main)
        startInputReader()
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            if !ready {
                ready = true
                emit(["event": "ready", "maxFrameBytes": maxFrameBytes])
            }
            central.scanForPeripherals(withServices: [serviceUUID],
                options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
        case .unknown, .resetting:
            return
        default:
            fail("bluetooth-state-\(central.state.rawValue)")
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi: NSNumber) {
        let name = advertisementData[CBAdvertisementDataLocalNameKey] as? String ?? peripheral.name
        guard name == expectedName else { return }
        central.stopScan()
        self.peripheral = peripheral
        peripheral.delegate = self
        central.connect(peripheral, options: nil)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        peripheral.discoverServices([serviceUUID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral,
                        error: Error?) {
        fail("connect-failed: \(error?.localizedDescription ?? "unknown")")
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral,
                        timestamp: CFAbsoluteTime, isReconnecting: Bool, error: Error?) {
        if let command = pendingWrite {
            emit(["event": "write", "id": command.id, "ok": false,
                  "error": "peripheral-disconnected"])
        }
        pendingWrite = nil
        requestCharacteristic = nil
        responseCharacteristic = nil
        self.peripheral = nil
        maxFrameBytes = 20
        central.scanForPeripherals(withServices: [serviceUUID],
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard error == nil,
              let service = peripheral.services?.first(where: { $0.uuid == serviceUUID }) else {
            fail("service-discovery-failed: \(error?.localizedDescription ?? "missing service")")
        }
        peripheral.discoverCharacteristics([requestUUID, responseUUID], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService,
                    error: Error?) {
        guard error == nil,
              let request = service.characteristics?.first(where: { $0.uuid == requestUUID }),
              let response = service.characteristics?.first(where: { $0.uuid == responseUUID }),
              request.properties.contains(.notify), response.properties.contains(.write) else {
            fail("characteristic-contract-mismatch: \(error?.localizedDescription ?? "missing property")")
        }
        requestCharacteristic = request
        responseCharacteristic = response
        // Reverted to the long-write limit while a voice regression is bisected.
        //
        // `.withoutResponse` reports the real ATT_MTU - 3, so frames fit in one
        // packet instead of being split into three Prepare Writes and an Execute
        // at 240-270ms each; it cut a 5.7KB snapshot from 2-4s to ~1.6s and is
        // the change this line wants to keep. But voice uploads started failing
        // in the same session it landed, and this is the only thing that touched
        // the BLE data path since voice last worked over BLE (firmware ecc265bc,
        // 2026-08-19, on 512-byte frames).
        //
        // The Watch reports an error code for the failing exchange and the
        // Bridge's cancel payload does not carry it, so the cause is not yet
        // known; the device's serial console has been silent. Rather than guess,
        // the frame size goes back to what voice is known to work on. Restore
        // `.withoutResponse` once the upload failure is understood - and keep
        // whichever answer the evidence gives, not this comment.
        maxFrameBytes = min(maximumFrameBytes,
                            peripheral.maximumWriteValueLength(for: .withResponse))
        guard maxFrameBytes >= 20 else { fail("negotiated-write-limit-too-small") }
        peripheral.setNotifyValue(true, for: request)
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didUpdateNotificationStateFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard error == nil, characteristic.uuid == requestUUID, characteristic.isNotifying else {
            fail("subscribe-failed: \(error?.localizedDescription ?? "not notifying")")
        }
        emit(["event": "ready", "maxFrameBytes": maxFrameBytes])
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard error == nil, characteristic.uuid == requestUUID,
              let frame = characteristic.value, !frame.isEmpty,
              frame.count <= maxFrameBytes else {
            fail("notification-invalid: \(error?.localizedDescription ?? "frame size")")
        }
        emit(["event": "frame", "data": frame.base64EncodedString()])
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard characteristic.uuid == responseUUID, let command = pendingWrite else {
            fail("unexpected-write-completion")
        }
        pendingWrite = nil
        if let error {
            emit(["event": "write", "id": command.id, "ok": false,
                  "error": String(error.localizedDescription.prefix(240))])
        } else {
            emit(["event": "write", "id": command.id, "ok": true])
        }
    }

    private func startInputReader() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { DispatchQueue.main.async { exit(EXIT_SUCCESS) }; return }
            DispatchQueue.main.async { self?.consume(data) }
        }
    }

    private func consume(_ data: Data) {
        inputBuffer.append(data)
        guard inputBuffer.count <= maximumControlLineBytes * 2 else { fail("stdin-buffer-limit") }
        while let newline = inputBuffer.firstIndex(of: 0x0a) {
            let line = inputBuffer.prefix(upTo: newline)
            inputBuffer.removeSubrange(...newline)
            if !line.isEmpty { handleLine(Data(line)) }
        }
    }

    private func handleLine(_ line: Data) {
        guard line.count <= maximumControlLineBytes,
              let value = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              value.count == 3, value["command"] as? String == "write",
              let id = value["id"] as? Int, id > 0,
              let encoded = value["data"] as? String,
              let frame = Data(base64Encoded: encoded), !frame.isEmpty,
              frame.count <= maxFrameBytes else { fail("invalid-write-command") }
        guard ready, pendingWrite == nil, let peripheral, let responseCharacteristic else {
            emit(["event": "write", "id": id, "ok": false, "error": "transport-not-ready"])
            return
        }
        pendingWrite = WriteCommand(id: id, frame: frame)
        peripheral.writeValue(frame, for: responseCharacteristic, type: .withResponse)
    }
}

@main
private enum VibeCodingBleHelper {
    // CBCentralManager keeps its delegate weakly. Retain the helper for the
    // whole process lifetime so state and discovery callbacks can arrive.
    private static var helper: BleHelper?

    static func main() {
        guard CommandLine.arguments.count == 2 else { fail("usage: helper EXPECTED_DEVICE_NAME") }
        let expectedName = CommandLine.arguments[1]
        guard expectedName.range(of: #"^VibeCoding-[0-9A-F]{6}$"#,
                                 options: .regularExpression) != nil else {
            fail("invalid-device-name")
        }
        helper = BleHelper(expectedName: expectedName)
        RunLoop.main.run()
    }
}
