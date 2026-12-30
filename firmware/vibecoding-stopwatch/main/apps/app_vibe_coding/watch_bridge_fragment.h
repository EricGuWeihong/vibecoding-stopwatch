/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstddef>
#include <cstdint>
#include <vector>

namespace vibecoding {

inline constexpr std::size_t kBleFragmentHeaderBytes = 16;
inline constexpr std::size_t kBleMaximumRecordBytes = 64 * 1024 + 40;

enum class BleFragmentStatus : uint8_t {
    Incomplete, Complete, Invalid, TooLarge, Conflict,
};

/**
 * "Poll now" from the Bridge, written on the response characteristic outside
 * any exchange: exactly "VCDB" 01 00 00 00. Eight bytes, so it can never be a
 * response fragment (16-byte header starting "SW"). It carries nothing and
 * only makes the Watch send its ordinary signed snapshot request, so the frame
 * itself is not sealed; it takes effect only after the link handshake has
 * completed and only from the current connection (watch_bridge_ble.cpp,
 * responseAccess). Declared to the Bridge as the `doorbell` capability.
 */
inline constexpr std::size_t kBleDoorbellFrameBytes = 8;

inline bool isBleDoorbellFrame(const uint8_t* frame, std::size_t length)
{
    return frame != nullptr && length == kBleDoorbellFrameBytes && frame[0] == 'V' && frame[1] == 'C' &&
           frame[2] == 'D' && frame[3] == 'B' && frame[4] == 1 && frame[5] == 0 && frame[6] == 0 && frame[7] == 0;
}

/**
 * Whether a doorbell should wake the receiver. One that lands while a response
 * is being reassembled is dropped: that exchange is already fetching, and the
 * Bridge rings only after its last response fragment anyway.
 */
inline bool bleDoorbellWakes(bool responseReassemblyActive)
{
    return !responseReassemblyActive;
}

bool encodeBleFragment(uint32_t messageId, uint32_t offset, uint32_t totalLength,
                       bool start, bool end, const uint8_t* payload, std::size_t payloadLength,
                       std::vector<uint8_t>& output);

class BleFragmentReassembler {
public:
    BleFragmentStatus push(const uint8_t* frame, std::size_t frameLength,
                           std::vector<uint8_t>& complete);
    void clear();
    std::size_t receivedBytes() const { return _received_bytes; }
    // The buffer for a message is allocated when its first fragment arrives, at
    // the length that fragment declares. Until the peer has authenticated, the
    // owner keeps this at the size of a handshake message so that a stranger
    // cannot make the device allocate a 64 KiB record buffer. Changing it drops
    // any message in progress.
    void setMaximumMessageBytes(std::size_t maximumBytes);

private:
    std::size_t _maximum_message_bytes = kBleMaximumRecordBytes;
    uint32_t _message_id = 0;
    uint32_t _total_length = 0;
    std::size_t _received_bytes = 0;
    bool _active = false;
    bool _end_seen = false;
    std::vector<uint8_t> _bytes;
};

}  // namespace vibecoding
