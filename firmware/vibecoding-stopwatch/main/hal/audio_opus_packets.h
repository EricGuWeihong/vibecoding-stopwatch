/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstddef>
#include <cstdint>

namespace stopwatch::audio {

/**
 * Stores encoded Opus packets back to back, each prefixed with its 16-bit
 * length, so the uploader can hand whole packets to the desktop.
 *
 * PCM cost 8 KiB per 0.25 s of audio and measured seven times slower than real
 * time to upload, capping a recording near ten seconds. Opus is roughly eight
 * times denser, and keeping the encoded form here - rather than the PCM -
 * shrinks the capture buffer by the same factor.
 *
 * Packet boundaries have to survive to the Bridge: it wraps each packet into an
 * Ogg page, and a container built from a re-split byte stream is rejected by
 * the ASR service.
 */
class OpusPacketBuffer {
public:
    static constexpr std::size_t kLengthPrefixBytes = 2;
    /** libopus never emits more than this for one frame at our settings. */
    static constexpr std::size_t kMaxPacketBytes = 1000;

    void reset(std::uint8_t* storage, std::size_t capacity)
    {
        _storage = storage;
        _capacity = storage == nullptr ? 0 : capacity;
        _head = 0;
        _used = 0;
        _count = 0;
        _base_offset = 0;
    }

    void clear()
    {
        _head = 0;
        _used = 0;
        _count = 0;
        _base_offset = 0;
    }

    bool append(const std::uint8_t* packet, std::size_t length)
    {
        if (_storage == nullptr || packet == nullptr) return false;
        if (length == 0 || length > kMaxPacketBytes) return false;
        if (length + kLengthPrefixBytes > _capacity - _used) return false;
        writeByte(_used, static_cast<std::uint8_t>(length & 0xff));
        writeByte(_used + 1, static_cast<std::uint8_t>((length >> 8) & 0xff));
        for (std::size_t index = 0; index < length; ++index) {
            writeByte(_used + kLengthPrefixBytes + index, packet[index]);
        }
        _used += kLengthPrefixBytes + length;
        ++_count;
        return true;
    }

    /**
     * Reads whole packets starting at the absolute stream `byteOffset`, never
     * splitting one, so acknowledged prefixes may be released without changing
     * the offsets or hash identity used by the Bridge protocol.
     */
    bool readFrom(std::size_t byteOffset, std::uint8_t* output, std::size_t outputCapacity,
                  std::size_t& bytesWritten, std::size_t& packetsWritten) const
    {
        bytesWritten = 0;
        packetsWritten = 0;
        if (_storage == nullptr || output == nullptr) return false;
        if (byteOffset < _base_offset || byteOffset > totalBytes()) return false;
        const std::size_t localOffset = byteOffset - _base_offset;
        if (!isPacketBoundary(localOffset)) return false;
        std::size_t cursor = localOffset;
        while (cursor + kLengthPrefixBytes <= _used) {
            std::size_t framed = 0;
            if (!framedPacketBytes(cursor, framed)) return false;
            if (bytesWritten + framed > outputCapacity) break;
            for (std::size_t index = 0; index < framed; ++index) {
                output[bytesWritten + index] = readByte(cursor + index);
            }
            bytesWritten += framed;
            ++packetsWritten;
            cursor += framed;
        }
        return true;
    }

    /**
     * Releases only a Bridge-acknowledged whole-packet prefix. The absolute
     * stream offset continues increasing while retained storage becomes free for
     * new packets, providing a bounded retransmission window for long recordings.
     */
    bool discardThrough(std::size_t byteOffset)
    {
        if (_storage == nullptr || byteOffset < _base_offset || byteOffset > totalBytes()) return false;
        const std::size_t releaseBytes = byteOffset - _base_offset;
        if (!isPacketBoundary(releaseBytes)) return false;
        std::size_t cursor = 0;
        std::size_t releasedPackets = 0;
        while (cursor < releaseBytes) {
            std::size_t framed = 0;
            if (!framedPacketBytes(cursor, framed)) return false;
            cursor += framed;
            ++releasedPackets;
        }
        if (_capacity > 0) _head = (_head + releaseBytes) % _capacity;
        _used -= releaseBytes;
        _count -= releasedPackets;
        _base_offset = byteOffset;
        if (_used == 0) _head = 0;
        return true;
    }

    /** Bytes currently retained for retransmission. */
    std::size_t usedBytes() const { return _used; }
    /** Cumulative encoded bytes produced during this recording. */
    std::size_t totalBytes() const { return _base_offset + _used; }
    std::size_t baseOffset() const { return _base_offset; }
    std::size_t packetCount() const { return _count; }
    std::size_t remainingBytes() const { return _capacity - _used; }
    bool full() const { return _capacity - _used < kLengthPrefixBytes + kMaxPacketBytes; }

private:
    std::uint8_t readByte(std::size_t logicalOffset) const
    {
        return _storage[(_head + logicalOffset) % _capacity];
    }

    void writeByte(std::size_t logicalOffset, std::uint8_t value)
    {
        _storage[(_head + logicalOffset) % _capacity] = value;
    }

    bool framedPacketBytes(std::size_t cursor, std::size_t& framed) const
    {
        framed = 0;
        if (cursor + kLengthPrefixBytes > _used) return false;
        const std::size_t length = static_cast<std::size_t>(readByte(cursor)) |
                                   (static_cast<std::size_t>(readByte(cursor + 1)) << 8);
        if (length == 0 || length > kMaxPacketBytes) return false;
        framed = kLengthPrefixBytes + length;
        return cursor + framed <= _used;
    }

    bool isPacketBoundary(std::size_t offset) const
    {
        if (offset > _used) return false;
        std::size_t cursor = 0;
        while (cursor < offset) {
            std::size_t framed = 0;
            if (!framedPacketBytes(cursor, framed)) return false;
            cursor += framed;
        }
        return cursor == offset;
    }

    std::uint8_t* _storage = nullptr;
    std::size_t _capacity = 0;
    std::size_t _head = 0;
    std::size_t _used = 0;
    std::size_t _count = 0;
    std::size_t _base_offset = 0;
};

}  // namespace stopwatch::audio
