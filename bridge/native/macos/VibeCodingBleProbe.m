#import <CoreBluetooth/CoreBluetooth.h>
#import <Foundation/Foundation.h>

static CBUUID *ServiceUUID(void) { return [CBUUID UUIDWithString:@"7D2EA28A-F7BD-485A-BD9D-92AD6ECFE93E"]; }
static CBUUID *RequestUUID(void) { return [CBUUID UUIDWithString:@"7D2EA28B-F7BD-485A-BD9D-92AD6ECFE93E"]; }
static CBUUID *ResponseUUID(void) { return [CBUUID UUIDWithString:@"7D2EA28C-F7BD-485A-BD9D-92AD6ECFE93E"]; }

@interface VCBProbe : NSObject <CBCentralManagerDelegate, CBPeripheralDelegate>
@property(nonatomic, strong) CBCentralManager *central;
@property(nonatomic, strong) CBPeripheral *peripheral;
@property(nonatomic, copy) NSString *expectedName;
@property(nonatomic) BOOL finished;
@property(nonatomic) BOOL succeeded;
@end

@implementation VCBProbe
- (instancetype)initWithName:(NSString *)name {
    if ((self = [super init])) {
        _expectedName = [name copy];
        _central = [[CBCentralManager alloc] initWithDelegate:self queue:nil];
    }
    return self;
}

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
    if (central.state == CBManagerStatePoweredOn) {
        // Do not filter during the diagnostic scan: this distinguishes a bad
        // advertised UUID encoding from a radio/advertising failure. Service
        // discovery below still enforces the exact VibeCoding UUID contract.
        [central scanForPeripheralsWithServices:nil options:@{CBCentralManagerScanOptionAllowDuplicatesKey: @NO}];
        printf("{\"event\":\"scan-started\",\"name\":\"%s\"}\n", self.expectedName.UTF8String);
        fflush(stdout);
    } else if (central.state != CBManagerStateUnknown && central.state != CBManagerStateResetting) {
        [self fail:[NSString stringWithFormat:@"bluetooth-state-%ld", (long)central.state]];
    }
}

- (void)centralManager:(CBCentralManager *)central didDiscoverPeripheral:(CBPeripheral *)peripheral
     advertisementData:(NSDictionary<NSString *, id> *)data RSSI:(NSNumber *)RSSI {
    NSString *name = data[CBAdvertisementDataLocalNameKey] ?: peripheral.name;
    if ([name hasPrefix:@"VibeCoding-"] && ![name isEqualToString:self.expectedName]) {
        printf("{\"event\":\"nearby-vibecoding\",\"name\":\"%s\"}\n", name.UTF8String);
        fflush(stdout);
    }
    if (![name isEqualToString:self.expectedName]) return;
    [central stopScan];
    self.peripheral = peripheral;
    peripheral.delegate = self;
    printf("{\"event\":\"discovered\",\"name\":\"%s\",\"rssi\":%s}\n",
           name.UTF8String, RSSI.stringValue.UTF8String);
    fflush(stdout);
    [central connectPeripheral:peripheral options:nil];
}

- (void)centralManager:(CBCentralManager *)central didConnectPeripheral:(CBPeripheral *)peripheral {
    printf("{\"event\":\"connected\",\"maximumWriteWithResponse\":%lu}\n",
           (unsigned long)[peripheral maximumWriteValueLengthForType:CBCharacteristicWriteWithResponse]);
    fflush(stdout);
    [peripheral discoverServices:@[ServiceUUID()]];
}

- (void)centralManager:(CBCentralManager *)central didFailToConnectPeripheral:(CBPeripheral *)peripheral
                 error:(NSError *)error {
    [self fail:[NSString stringWithFormat:@"connect-failed: %@", error.localizedDescription ?: @"unknown"]];
}

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverServices:(NSError *)error {
    CBService *target = nil;
    for (CBService *service in peripheral.services) if ([service.UUID isEqual:ServiceUUID()]) target = service;
    if (error || !target) {
        [self fail:[NSString stringWithFormat:@"service-discovery-failed: %@", error.localizedDescription ?: @"missing service"]];
        return;
    }
    [peripheral discoverCharacteristics:@[RequestUUID(), ResponseUUID()] forService:target];
}

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverCharacteristicsForService:(CBService *)service
              error:(NSError *)error {
    CBCharacteristic *request = nil, *response = nil;
    for (CBCharacteristic *characteristic in service.characteristics) {
        if ([characteristic.UUID isEqual:RequestUUID()]) request = characteristic;
        if ([characteristic.UUID isEqual:ResponseUUID()]) response = characteristic;
    }
    if (error || !request || !response || !(request.properties & CBCharacteristicPropertyNotify) ||
        !(response.properties & CBCharacteristicPropertyWrite)) {
        [self fail:@"characteristic-contract-mismatch"];
        return;
    }
    puts("{\"event\":\"contract-ok\",\"request\":\"notify\",\"response\":\"write\"}");
    fflush(stdout);
    [peripheral setNotifyValue:YES forCharacteristic:request];
}

- (void)peripheral:(CBPeripheral *)peripheral didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
              error:(NSError *)error {
    if (error || ![characteristic.UUID isEqual:RequestUUID()] || !characteristic.isNotifying) {
        [self fail:[NSString stringWithFormat:@"subscribe-failed: %@", error.localizedDescription ?: @"not notifying"]];
        return;
    }
    self.succeeded = YES;
    self.finished = YES;
    puts("{\"event\":\"ready\"}");
    fflush(stdout);
}

- (void)fail:(NSString *)message {
    if (self.finished) return;
    self.finished = YES;
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:@{ @"event": @"error", @"message": message } options:0 error:nil];
    fwrite(encoded.bytes, 1, encoded.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *name = argc > 1 ? [NSString stringWithUTF8String:argv[1]] : @"VibeCoding-000001";
        VCBProbe *probe = [[VCBProbe alloc] initWithName:name];
        NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:20];
        while (!probe.finished && [deadline timeIntervalSinceNow] > 0) {
            [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
        }
        if (!probe.finished) [probe fail:@"timeout"];
        return probe.succeeded ? EXIT_SUCCESS : EXIT_FAILURE;
    }
}
