/*
 * Host-side interoperability test for key derivation and the BLE link handshake.
 * SPDX-License-Identifier: MIT
 *
 * Runs the firmware implementation against real mbedTLS and compares it, byte
 * for byte, with the vectors asserted by the Bridge tests
 * (bridge/test/key-derivation.test.ts, ble-session.test.ts, ble-contract.test.ts).
 * Both sides are pinned to the same numbers, so they cannot drift apart.
 */
#include "apps/app_vibe_coding/watch_bridge_ble_session.h"
#include "apps/app_vibe_coding/watch_bridge_kdf.h"

#include <cassert>
#include <cstring>
#include <string>

namespace {

using namespace vibecoding;

std::string toHex(const uint8_t* bytes, std::size_t length)
{
    static constexpr char digits[] = "0123456789abcdef";
    std::string hex;
    for (std::size_t index = 0; index < length; ++index) {
        hex += digits[bytes[index] >> 4];
        hex += digits[bytes[index] & 15];
    }
    return hex;
}

std::vector<uint8_t> fromHex(const std::string& hex)
{
    std::vector<uint8_t> bytes;
    for (std::size_t index = 0; index + 1 < hex.size(); index += 2) {
        bytes.push_back(static_cast<uint8_t>(std::stoul(hex.substr(index, 2), nullptr, 16)));
    }
    return bytes;
}

// Stands in for esp_fill_random. The handshake draws its 16-byte nonce first and
// its 32-byte ephemeral secret second; the vector fixes them to 00..0f and
// 20..3f. Later draws are mbedTLS blinding, which must not change any output.
uint8_t s_draw = 0;
void scriptedRandom(uint8_t* output, std::size_t length)
{
    const uint8_t start = s_draw == 0 ? 0x00 : s_draw == 1 ? 0x20 : static_cast<uint8_t>(0xa0 + s_draw);
    for (std::size_t index = 0; index < length; ++index) output[index] = static_cast<uint8_t>(start + index);
    ++s_draw;
}

const char* const kWatchHello =
    "5643483201000000000102030405060708090a0b0c0d0e0f"
    "358072d6365880d1aeea329adf9121383851ed21a28e3b75e965d0d2cd166254";
const char* const kBridgeHello =
    "5643483202000000101112131415161718191a1b1c1d1e1f"
    "79a631eede1bf9c98f12032cdeadd0e7a079398fc786b88cc846ec89af85a51a"
    "2d3b830c28729dd04f9be4fbbf66980339e822ff2e5312dc457dc8b8fdff79a1";
const char* const kWatchFinished =
    "5643483203000000" "7f894304a06eda39e9e223237c836d74d0e08d8548f27cd12713838ffb418294";
const char* const kWatchToBridge = "c2f384fc4928c808da64e02a6293b55a9d75598c184f503d77b02ce055dcf1ca";
const char* const kBridgeToWatch = "f96a64f2d848ff68909ba79be6395d4e8f15119cc77ef9c897c6c0455bda0480";

bool beginScripted(BleWatchHandshake& handshake, const WatchKey& handshakeKey, std::vector<uint8_t>& hello)
{
    s_draw = 0;
    return handshake.begin(handshakeKey, scriptedRandom, hello);
}

}  // namespace

int main()
{
    WatchKey authKey = {};
    authKey.fill(0x5a);

    // --- one labelled HKDF-SHA256 key per use of the pairing key
    WatchKey derived = {};
    assert(deriveWatchKey(authKey, kKeyLabelEnvelopeMac, derived));
    assert(toHex(derived.data(), derived.size()) ==
           "705a12bfbe6fa58afead70dd0789ce02dc30c8189793721297e4dbb6570d868f");
    WatchKey handshakeKey = {};
    assert(deriveWatchKey(authKey, kKeyLabelBleHandshake, handshakeKey));
    assert(toHex(handshakeKey.data(), handshakeKey.size()) ==
           "58336ea94a887e0fd6259ad6ec9195fb28f8ef9e7415250d2473a6675721d619");
    assert(deriveWatchKey(authKey, kKeyLabelBleAdvertisedName, derived));
    assert(toHex(derived.data(), derived.size()) ==
           "dbbfac11933577cdb40aec29e6c9517722b58d2a349c6b4ee7bdbb6edc74917e");
    assert(deriveWatchKey(authKey, kKeyLabelMaintenanceAead, derived));
    assert(toHex(derived.data(), derived.size()) ==
           "101a2f54267dbd57300b1d430315e25a0429160870ab3af95d0c5c345987e4ef");
    // An all-zero key is "no pairing", never key material.
    assert(!deriveWatchKey(WatchKey{}, kKeyLabelEnvelopeMac, derived));
    assert(derived == WatchKey{});

    // --- advertised name: derived from the pairing, generic without one
    std::array<char, 20> name = {};
    assert(bleAdvertisedName(authKey, name));
    assert(std::strcmp(name.data(), "VibeCoding-DBBFAC") == 0);
    assert(!bleAdvertisedName(WatchKey{}, name));
    assert(std::strcmp(name.data(), "VibeCoding") == 0);

    // --- handshake: the Watch side against the Bridge's recorded messages
    {
        BleWatchHandshake handshake;
        std::vector<uint8_t> hello;
        assert(beginScripted(handshake, handshakeKey, hello));
        assert(hello.size() == kBleWatchHelloBytes);
        assert(toHex(hello.data(), hello.size()) == kWatchHello);

        const std::vector<uint8_t> bridgeHello = fromHex(kBridgeHello);
        assert(bridgeHello.size() == kBleBridgeHelloBytes && bridgeHello.size() <= kBleHandshakeMaximumBytes);
        std::vector<uint8_t> finished;
        BleSessionKeys keys;
        assert(handshake.finish(bridgeHello.data(), bridgeHello.size(), finished, keys));
        assert(finished.size() == kBleWatchFinishedBytes);
        assert(toHex(finished.data(), finished.size()) == kWatchFinished);
        assert(toHex(keys.watch_to_bridge.data(), 32) == kWatchToBridge);
        assert(toHex(keys.bridge_to_watch.data(), 32) == kBridgeToWatch);
        assert(keys.watch_to_bridge != keys.bridge_to_watch);
        // One answer per hello.
        assert(!handshake.finish(bridgeHello.data(), bridgeHello.size(), finished, keys));
        assert(finished.empty() && keys.watch_to_bridge == WatchKey{});
    }

    // --- a peer that cannot compute the tag gets no keys and no finished message
    const auto rejects = [&](const WatchKey& key, std::vector<uint8_t> bridgeHello) {
        BleWatchHandshake handshake;
        std::vector<uint8_t> hello;
        assert(beginScripted(handshake, key, hello));
        std::vector<uint8_t> finished = {1, 2, 3};
        BleSessionKeys keys;
        keys.watch_to_bridge.fill(0xee);
        const bool accepted = handshake.finish(bridgeHello.data(), bridgeHello.size(), finished, keys);
        assert(finished.empty());
        assert(keys.watch_to_bridge == WatchKey{} && keys.bridge_to_watch == WatchKey{});
        return !accepted;
    };
    // Another pairing key on this side: the recorded Bridge tag no longer fits.
    WatchKey otherHandshakeKey = handshakeKey;
    otherHandshakeKey[0] ^= 1;
    assert(rejects(otherHandshakeKey, fromHex(kBridgeHello)));
    // Each transcript field is covered: nonce, ephemeral key, tag.
    for (std::size_t offset : {std::size_t{10}, std::size_t{30}, std::size_t{60}}) {
        std::vector<uint8_t> tampered = fromHex(kBridgeHello);
        tampered[offset] ^= 1;
        assert(rejects(handshakeKey, tampered));
    }
    // Malformed: wrong type, reserved bytes, truncated, oversized.
    std::vector<uint8_t> malformed = fromHex(kBridgeHello);
    malformed[4] = 1;
    assert(rejects(handshakeKey, malformed));
    malformed = fromHex(kBridgeHello);
    malformed[6] = 1;
    assert(rejects(handshakeKey, malformed));
    malformed = fromHex(kBridgeHello);
    malformed.pop_back();
    assert(rejects(handshakeKey, malformed));
    malformed = fromHex(kBridgeHello);
    malformed.push_back(0);
    assert(rejects(handshakeKey, malformed));

    // --- X25519 itself: a low-order peer key must never yield a "shared" secret.
    // Tested on the primitive, not through finish(): there the forged hello
    // would be turned away by its tag whether or not the key agreement had
    // refused the point, and the test would prove nothing about X25519.
    {
        // RFC 7748 section 6.1: the function computes real results...
        std::array<uint8_t, 32> alice = {};
        const std::vector<uint8_t> aliceSecret =
            fromHex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
        std::memcpy(alice.data(), aliceSecret.data(), alice.size());
        std::array<uint8_t, 32> output = {};
        s_draw = 9;
        assert(bleX25519(alice, nullptr, scriptedRandom, output.data()));
        assert(toHex(output.data(), output.size()) ==
               "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
        const std::vector<uint8_t> bobPublic =
            fromHex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
        assert(bleX25519(alice, bobPublic.data(), scriptedRandom, output.data()));
        assert(toHex(output.data(), output.size()) ==
               "4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");

        // ...and refuses every point of small order (0, 1, the two of order 8,
        // p-1, and the non-canonical encodings p and p+1), leaving no output.
        for (const char* lowOrderPoint : {
                 "0000000000000000000000000000000000000000000000000000000000000000",
                 "0100000000000000000000000000000000000000000000000000000000000000",
                 "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
                 "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
                 "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
                 "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
                 "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"}) {
            const std::vector<uint8_t> point = fromHex(lowOrderPoint);
            output.fill(0xee);
            assert(!bleX25519(alice, point.data(), scriptedRandom, output.data()));
            assert(output == (std::array<uint8_t, 32>{}));
        }
        assert(!bleX25519(alice, bobPublic.data(), nullptr, output.data()));
    }

    // --- a recorded bridge-hello does not answer a fresh hello
    {
        BleWatchHandshake handshake;
        std::vector<uint8_t> hello;
        s_draw = 5;  // different nonce and secret than the recorded exchange
        assert(handshake.begin(handshakeKey, scriptedRandom, hello));
        assert(toHex(hello.data(), hello.size()) != kWatchHello);
        const std::vector<uint8_t> replayed = fromHex(kBridgeHello);
        std::vector<uint8_t> finished;
        BleSessionKeys keys;
        assert(!handshake.finish(replayed.data(), replayed.size(), finished, keys));
    }

    // --- finish without begin, and begin without a random source
    {
        BleWatchHandshake handshake;
        const std::vector<uint8_t> bridgeHello = fromHex(kBridgeHello);
        std::vector<uint8_t> finished;
        std::vector<uint8_t> hello;
        BleSessionKeys keys;
        assert(!handshake.finish(bridgeHello.data(), bridgeHello.size(), finished, keys));
        assert(!handshake.begin(handshakeKey, nullptr, hello));
    }
    return 0;
}
