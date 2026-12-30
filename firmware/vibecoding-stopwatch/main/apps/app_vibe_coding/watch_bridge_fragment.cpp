/* SPDX-License-Identifier: MIT */
#include "watch_bridge_fragment.h"

#include <algorithm>

namespace vibecoding {
namespace {
constexpr uint16_t kMagic = 0x5357;
constexpr uint8_t kVersion = 1;
constexpr uint8_t kStart = 1;
constexpr uint8_t kEnd = 2;

void put16(uint8_t* out, uint16_t value) {
    out[0] = static_cast<uint8_t>(value >> 8);
    out[1] = static_cast<uint8_t>(value);
}
void put32(uint8_t* out, uint32_t value) {
    out[0] = static_cast<uint8_t>(value >> 24);
    out[1] = static_cast<uint8_t>(value >> 16);
    out[2] = static_cast<uint8_t>(value >> 8);
    out[3] = static_cast<uint8_t>(value);
}
uint16_t get16(const uint8_t* in) { return uint16_t(in[0]) << 8 | in[1]; }
uint32_t get32(const uint8_t* in) {
    return uint32_t(in[0]) << 24 | uint32_t(in[1]) << 16 | uint32_t(in[2]) << 8 | in[3];
}
}

bool encodeBleFragment(uint32_t messageId, uint32_t offset, uint32_t totalLength,
                       bool start, bool end, const uint8_t* payload, std::size_t payloadLength,
                       std::vector<uint8_t>& output)
{
    if ((!payload && payloadLength != 0) || totalLength > kBleMaximumRecordBytes ||
        offset > totalLength || payloadLength > totalLength - offset ||
        start != (offset == 0) || end != (offset + payloadLength == totalLength)) return false;
    output.assign(kBleFragmentHeaderBytes + payloadLength, 0);
    put16(output.data(), kMagic);
    output[2] = kVersion;
    output[3] = (start ? kStart : 0) | (end ? kEnd : 0);
    put32(output.data() + 4, messageId);
    put32(output.data() + 8, offset);
    put32(output.data() + 12, totalLength);
    if (payloadLength) std::copy(payload, payload + payloadLength, output.begin() + kBleFragmentHeaderBytes);
    return true;
}

BleFragmentStatus BleFragmentReassembler::push(const uint8_t* frame, std::size_t frameLength,
                                                std::vector<uint8_t>& complete)
{
    complete.clear();
    if (!frame || frameLength < kBleFragmentHeaderBytes || get16(frame) != kMagic ||
        frame[2] != kVersion || (frame[3] & ~(kStart | kEnd)) != 0) return BleFragmentStatus::Invalid;
    const bool start = (frame[3] & kStart) != 0;
    const bool end = (frame[3] & kEnd) != 0;
    const uint32_t messageId = get32(frame + 4);
    const uint32_t offset = get32(frame + 8);
    const uint32_t total = get32(frame + 12);
    const std::size_t payloadLength = frameLength - kBleFragmentHeaderBytes;
    if (total == 0 || total > _maximum_message_bytes || offset > total ||
        payloadLength > total - offset || start != (offset == 0) ||
        end != (offset + payloadLength == total)) { clear(); return BleFragmentStatus::TooLarge; }
    if (!_active) {
        if (!start) return BleFragmentStatus::Invalid;
        _active = true; _message_id = messageId; _total_length = total;
        _bytes.assign(total, 0); _received_bytes = 0; _end_seen = false;
    }
    if (messageId != _message_id || total != _total_length || offset != _received_bytes ||
        _end_seen) { clear(); return BleFragmentStatus::Conflict; }
    std::copy(frame + kBleFragmentHeaderBytes, frame + frameLength, _bytes.begin() + offset);
    _received_bytes += payloadLength;
    _end_seen = end;
    if (!_end_seen) return BleFragmentStatus::Incomplete;
    if (_received_bytes != _total_length) { clear(); return BleFragmentStatus::Invalid; }
    complete = std::move(_bytes);
    clear();
    return BleFragmentStatus::Complete;
}

void BleFragmentReassembler::setMaximumMessageBytes(std::size_t maximumBytes)
{
    _maximum_message_bytes = std::min(maximumBytes, kBleMaximumRecordBytes);
    clear();
}

void BleFragmentReassembler::clear()
{
    _message_id = 0; _total_length = 0; _received_bytes = 0;
    _active = false; _end_seen = false; _bytes.clear();
}

}  // namespace vibecoding
