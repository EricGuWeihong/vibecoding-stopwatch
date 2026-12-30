#include "hal/audio_opus_packets.h"

#include <array>
#include <cassert>
#include <cstddef>
#include <cstdint>

int main()
{
    using stopwatch::audio::OpusPacketBuffer;
    std::array<std::uint8_t, 20> storage = {};
    OpusPacketBuffer buffer;
    buffer.reset(storage.data(), storage.size());

    const std::array<std::uint8_t, 3> first = {1, 2, 3};
    const std::array<std::uint8_t, 5> second = {4, 5, 6, 7, 8};
    const std::array<std::uint8_t, 8> third = {9, 10, 11, 12, 13, 14, 15, 16};
    assert(buffer.append(first.data(), first.size()));
    assert(buffer.append(second.data(), second.size()));
    assert(buffer.totalBytes() == 12);
    assert(buffer.usedBytes() == 12);

    // ACK the first packet. The absolute stream position remains 12 while five
    // bytes of retained storage become available for the rolling tail.
    assert(buffer.discardThrough(5));
    assert(buffer.baseOffset() == 5);
    assert(buffer.totalBytes() == 12);
    assert(buffer.usedBytes() == 7);
    assert(!buffer.discardThrough(6));  // never discard through a packet body

    // This packet wraps around the end of storage; whole-packet reads must remain
    // byte-identical and use cumulative offsets rather than ring indices.
    assert(buffer.append(third.data(), third.size()));
    assert(buffer.totalBytes() == 22);
    std::array<std::uint8_t, 20> output = {};
    std::size_t bytes = 0;
    std::size_t packets = 0;
    assert(buffer.readFrom(5, output.data(), output.size(), bytes, packets));
    assert(bytes == 17);
    assert(packets == 2);
    assert(output[0] == second.size() && output[1] == 0);
    for (std::size_t index = 0; index < second.size(); ++index) {
        assert(output[2 + index] == second[index]);
    }
    const std::size_t thirdOffset = 2 + second.size();
    assert(output[thirdOffset] == third.size() && output[thirdOffset + 1] == 0);
    for (std::size_t index = 0; index < third.size(); ++index) {
        assert(output[thirdOffset + 2 + index] == third[index]);
    }

    // The second packet's ACK was lost, while the third packet arrived during
    // reconnect. The old 8 KiB replay read includes both and cannot match the
    // acknowledged byte delta. An exact-size read hashes only the committed one.
    const std::size_t acknowledgedOffset = 12;
    const std::size_t localOffset = 5;
    const std::size_t committedBytes = acknowledgedOffset - localOffset;
    assert(buffer.readFrom(localOffset, output.data(), committedBytes, bytes, packets));
    assert(bytes == committedBytes && packets == 1);
    assert(buffer.totalBytes() == 22);
    assert(buffer.discardThrough(acknowledgedOffset));
    assert(buffer.baseOffset() == 12);
    assert(buffer.usedBytes() == 10);
    assert(buffer.readFrom(12, output.data(), output.size(), bytes, packets));
    assert(bytes == 10 && packets == 1);
    assert(!buffer.readFrom(11, output.data(), output.size(), bytes, packets));
    assert(buffer.discardThrough(22));
    assert(buffer.usedBytes() == 0);
    assert(buffer.totalBytes() == 22);
    return 0;
}
