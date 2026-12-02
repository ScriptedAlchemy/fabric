#pragma once
#include "ownership-model.h"
#include <algorithm>
#include <array>
#include <bit>
#include <bitset>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <span>
#include <stdexcept>
#include <vector>

class PagerModelFormat {
  static constexpr uint32_t headerBytes = 32, entryBytes = 18, scoreBytes = 5;
  static constexpr uint32_t legacyHeads = 4, legacySlots = 512;
  static constexpr uint32_t maxEntries = legacyHeads * legacySlots, maxScores = 4 * 1024 * 1024;
  static constexpr uint32_t magic = 0x4d504b55;
  static constexpr size_t logisticBytes = 8 + sizeof(OwnershipLogistic::weights);
  static_assert(sizeof(float) == 4 && std::numeric_limits<float>::is_iec559);

  static void valid(bool condition) {
    if (!condition) throw std::runtime_error("invalid or incompatible pager model seed");
  }
  static void put(std::vector<uint8_t>& out, uint64_t value, unsigned bytes) {
    for (unsigned i = 0; i < bytes; ++i) { out.push_back(uint8_t(value)); value >>= 8; }
  }
  static uint64_t get(std::span<const uint8_t> bytes, size_t& pos, unsigned n) {
    valid(pos <= bytes.size() && n <= bytes.size() - pos);
    uint64_t value = 0;
    for (unsigned i = 0; i < n; ++i) value |= uint64_t(bytes[pos++]) << (8 * i);
    return value;
  }
  static uint32_t crc(std::span<const uint8_t> bytes) {
    static const auto table = [] {
      std::array<uint32_t, 256> t{};
      for (unsigned i = 0; i < t.size(); ++i) {
        uint32_t r = i;
        for (unsigned b = 0; b < 8; ++b) r = (r >> 1) ^ ((r & 1) ? 0xedb88320u : 0);
        t[i] = r;
      }
      return t;
    }();
    uint32_t r = UINT32_MAX;
    for (auto byte : bytes) r = table[(r ^ byte) & 255] ^ (r >> 8);
    return ~r;
  }

  // Older files include at most one record per head and hashed slot.
  static void skipLegacyEntries(std::span<const uint8_t> bytes, size_t& pos, uint32_t count,
                                bool legacy, uint32_t pages) {
    for (unsigned h = 0; h < legacyHeads; ++h) {
      auto prior = get(bytes, pos, 1);
      valid(prior <= 12 && (legacy || prior == 6));
    }
    if (!count) return;
    std::bitset<maxEntries> occupied;
    for (uint32_t i = 0; i < count; ++i) {
      auto head = get(bytes, pos, 1), evidence = get(bytes, pos, 1);
      auto tag = get(bytes, pos, 8), delta = get(bytes, pos, 8);
      valid(head < legacyHeads && evidence && evidence <= 7 && (tag >> 32) <= 1 &&
            delta < 2 * uint64_t(pages) - 1);
      auto feature = uint32_t(tag);
      valid((head != 0 || feature < pages) && (head != 1 || feature < 64) &&
            (head != 2 || feature < 4096));
      tag = (tag ^ (tag >> 30)) * 0xbf58476d1ce4e5b9ULL;
      tag = (tag ^ (tag >> 27)) * 0x94d049bb133111ebULL;
      auto slot = head * legacySlots + ((tag ^ (tag >> 31)) % legacySlots);
      valid(!occupied.test(slot));
      occupied.set(slot);
    }
  }
  static void validateWeight(float weight, unsigned index) {
    valid(std::isfinite(weight) && std::abs(weight) <= std::numeric_limits<float>::max() / 8);
    if (index >= OwnershipLogistic::costBase) valid(weight >= 0 && weight <= 1'000'000);
  }

 public:
  static constexpr size_t maxBytes = headerBytes + size_t(maxEntries) * entryBytes +
                                     size_t(maxScores) * scoreBytes + logisticBytes + 4;

  template<class Score>
  static std::vector<uint8_t> save(uint32_t pageSize, uint32_t pages, Score score,
                                   const OwnershipLogistic& logistic) {
    valid(pageSize && pages);
    std::vector<uint8_t> out;
    for (uint32_t word : {magic, 3u, 2u, pageSize, pages, 0u, 0u})
      put(out, word, 4);
    out.insert(out.end(), legacyHeads, 6);
    uint32_t scores = 0;
    for (uint32_t p = 0; p < pages; ++p) {
      const int value = score(p);
      if (!value) continue;
      valid(value >= -3 && value <= 5 && scores < maxScores);
      put(out, p, 4);
      put(out, value + 3, 1);
      ++scores;
    }
    for (unsigned i = 0; i < 4; ++i) out[24 + i] = uint8_t(scores >> (8 * i));
    put(out, logistic.trainingCount, 8);
    for (unsigned i = 0; i < logistic.weights.size(); ++i) {
      float weight = logistic.weights[i];
      validateWeight(weight, i);
      put(out, std::bit_cast<uint32_t>(weight), 4);
    }
    put(out, crc(out), 4);
    return out;
  }

  template<class SetScore>
  static uint32_t restore(std::span<const uint8_t> bytes, bool ownership, uint32_t pageSize,
                          uint32_t pages, SetScore setScore, OwnershipLogistic* logistic,
                          bool* restoredHead = nullptr) {
    valid(pageSize && pages && bytes.size() >= headerBytes + 4 && bytes.size() <= maxBytes);
    size_t checksum = bytes.size() - 4, end = checksum, pos = 0;
    valid(get(bytes, end, 4) == crc(bytes.first(checksum)));
    valid(get(bytes, pos, 4) == magic);
    auto version = get(bytes, pos, 4), flags = get(bytes, pos, 4);
    bool legacy = flags & 1, hasScores = flags & 2;
    valid(flags <= 3 && (!hasScores || ownership) &&
          (version == 1 || ((version == 2 || version == 3) && hasScores && logistic)));
    valid(get(bytes, pos, 4) == pageSize && get(bytes, pos, 4) == pages);
    auto entries = get(bytes, pos, 4), scores = get(bytes, pos, 4);
    valid(entries <= maxEntries && (legacy || !entries) &&
          scores <= std::min(pages, maxScores) && (hasScores || !scores) &&
          checksum == headerBytes + entries * entryBytes + scores * scoreBytes +
                      (version == 3 ? logisticBytes : version == 2 ? 8 + 91 * 4 : 0));
    skipLegacyEntries(bytes, pos, uint32_t(entries), legacy, pages);
    size_t startScores = pos;
    uint32_t previous = 0;
    for (uint32_t i = 0; i < scores; ++i) {
      auto page = get(bytes, pos, 4), value = get(bytes, pos, 1);
      valid(page < pages && (!i || page > previous) && value <= 8 && value != 3);
      previous = uint32_t(page);
    }
    OwnershipLogistic restored;
    if (version >= 2) {
      restored.trainingCount = get(bytes, pos, 8);
      const unsigned count = version == 2 ? 91 : OwnershipLogistic::count;
      for (unsigned i = 0; i < count; ++i) {
        float& weight = restored.weights[i];
        weight = std::bit_cast<float>(uint32_t(get(bytes, pos, 4)));
        validateWeight(weight, i);
      }
    }

    pos = startScores;
    for (uint32_t i = 0; i < scores; ++i) {
      auto page = uint32_t(get(bytes, pos, 4));
      setScore(page, int8_t(int(get(bytes, pos, 1)) - 3));
    }
    if (logistic) *logistic = restored;
    if (restoredHead) *restoredHead = version >= 2;
    return uint32_t(scores);
  }
};
