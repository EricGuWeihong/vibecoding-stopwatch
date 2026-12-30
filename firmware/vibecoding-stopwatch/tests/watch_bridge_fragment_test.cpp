#include "apps/app_vibe_coding/watch_bridge_fragment.h"
#include <cassert>
#include <vector>

int main()
{
    using namespace vibecoding;
    std::vector<uint8_t> payload(97);
    for (std::size_t i = 0; i < payload.size(); ++i) payload[i] = static_cast<uint8_t>(i);
    BleFragmentReassembler reassembler;
    std::vector<uint8_t> complete;
    for (std::size_t offset = 0; offset < payload.size();) {
        const std::size_t count = std::min<std::size_t>(19, payload.size() - offset);
        std::vector<uint8_t> frame;
        assert(encodeBleFragment(42, static_cast<uint32_t>(offset), static_cast<uint32_t>(payload.size()), offset == 0,
                                 offset + count == payload.size(), payload.data() + offset, count, frame));
        const auto status = reassembler.push(frame.data(), frame.size(), complete);
        assert(status == (offset + count == payload.size() ? BleFragmentStatus::Complete
                                                           : BleFragmentStatus::Incomplete));
        offset += count;
    }
    assert(complete == payload);
    std::vector<uint8_t> frame;
    assert(encodeBleFragment(1, 0, 40, true, false, payload.data(), 10, frame));
    assert(reassembler.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Incomplete);
    assert(encodeBleFragment(1, 20, 40, false, false, payload.data(), 10, frame));
    assert(reassembler.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Conflict);
    assert(reassembler.receivedBytes() == 0);

    // Before a peer has authenticated, the reassembler is held to the size of a
    // handshake message: a first fragment declaring a full 64 KiB record must
    // be refused instead of allocating that buffer.
    BleFragmentReassembler gated;
    gated.setMaximumMessageBytes(128);
    std::vector<uint8_t> large(4096, 0x5a);
    assert(encodeBleFragment(7, 0, static_cast<uint32_t>(kBleMaximumRecordBytes), true, false,
                             large.data(), 100, frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::TooLarge);
    assert(encodeBleFragment(8, 0, 129, true, false, large.data(), 100, frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::TooLarge);
    assert(gated.receivedBytes() == 0);
    // A handshake-sized message still goes through.
    assert(encodeBleFragment(9, 0, 88, true, false, large.data(), 60, frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Incomplete);
    assert(encodeBleFragment(9, 60, 88, false, true, large.data(), 28, frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Complete);
    assert(complete.size() == 88);
    // Raising the limit after authentication admits records; it never exceeds
    // the record maximum, and changing it drops a message in progress.
    assert(encodeBleFragment(10, 0, 88, true, false, large.data(), 60, frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Incomplete);
    gated.setMaximumMessageBytes(kBleMaximumRecordBytes * 2);
    assert(gated.receivedBytes() == 0);
    assert(encodeBleFragment(11, 0, 4096, true, true, large.data(), large.size(), frame));
    assert(gated.push(frame.data(), frame.size(), complete) == BleFragmentStatus::Complete);
    assert(complete == large);
    // The doorbell is exactly eight bytes "VCDB" 01 00 00 00 and never a fragment.
    const uint8_t doorbell[] = {'V', 'C', 'D', 'B', 1, 0, 0, 0};
    assert(isBleDoorbellFrame(doorbell, sizeof(doorbell)));
    assert(!isBleDoorbellFrame(doorbell, sizeof(doorbell) - 1));
    assert(!isBleDoorbellFrame(nullptr, sizeof(doorbell)));
    uint8_t otherVersion[] = {'V', 'C', 'D', 'B', 2, 0, 0, 0};
    assert(!isBleDoorbellFrame(otherVersion, sizeof(otherVersion)));
    std::vector<uint8_t> longer(doorbell, doorbell + sizeof(doorbell));
    longer.push_back(0);
    assert(!isBleDoorbellFrame(longer.data(), longer.size()));
    // A real fragment (16-byte header) is never taken for one, and the doorbell
    // is never accepted by the reassembler as a fragment either.
    assert(encodeBleFragment(9, 0, 8, true, true, doorbell, sizeof(doorbell), frame));
    assert(!isBleDoorbellFrame(frame.data(), frame.size()));
    BleFragmentReassembler fresh;
    assert(fresh.push(doorbell, sizeof(doorbell), complete) == BleFragmentStatus::Invalid);
    // Wakes the receiver only between responses.
    assert(bleDoorbellWakes(false));
    assert(!bleDoorbellWakes(true));
    return 0;
}
