#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <bit>
#include <cstdint>
#include <cstddef>
#include <span>
#include <stdexcept>
#include <vector>
#include "ownership-model.h"
#include <limits>

// Each expert predicts a delta. Only uninterrupted demand observations train it:
// installing a read-only speculative copy hides subsequent reads from userfaultfd.
class ContextualSuccessors {
  friend class PagerModelFormat;
  static constexpr unsigned heads = 4, slots = 512;
  static constexpr uint32_t unknown = UINT32_MAX;
  struct History { uint32_t prev = unknown, last = unknown; bool write = false; };
  struct Stream {
    uint32_t tid = unknown;
    History history;
    std::array<int8_t, heads> weights{};
    unsigned eligible = 0, audit = 0;
    bool censored = false;
    uint32_t shadow = unknown;
  };
  struct Entry {
    uint64_t tag = UINT64_MAX;
    int64_t delta = 0, challenger = 0;
    uint8_t streak = 0;
    uint8_t evidence = 0;
    void train(uint64_t key, int64_t observed) {
      if (key != tag || !evidence) {
        tag = key; delta = observed; evidence = 1; streak = 0;
      } else if (delta == observed) {
        evidence = std::min(7, evidence + 1); streak = 0;
      } else {
        if (streak && challenger == observed) {
          delta = observed; evidence = 2; streak = 0;
        } else {
          challenger = observed; streak = 1;
          evidence = evidence > 1 ? evidence - 1 : 0;
        }
      }
    }
  };
  std::array<std::array<Entry, slots>, heads> table{};
  std::array<Stream, 64> streams{};
  std::array<int8_t, heads> priorWeights{};
  unsigned active = 0, count = 0, next = 0;
  std::array<uint32_t, 2> candidates{};

  static unsigned hash(uint64_t key) {
    key ^= key >> 30;
    key *= 0xbf58476d1ce4e5b9ULL;
    key ^= key >> 27;
    key *= 0x94d049bb133111ebULL;
    return unsigned(key ^ (key >> 31));
  }
  static uint32_t feature(unsigned head, History h) {
    switch (head) {
      case 0: return h.last;
      case 1: return h.last % 64;
      case 2: return (h.prev % 64) * 64 + h.last % 64;
      default: return uint32_t(h.last - h.prev);
    }
  }
  static uint64_t context(unsigned head, History h) {
    return (uint64_t(h.write) << 32) | feature(head, h);
  }
  void train(Stream& stream, uint32_t actual, bool write) {
    auto h = stream.history;
    if (h.last == unknown) return;
    // Zero is an abstention target. A write can inform the next read prediction,
    // but the pager must acquire writable ownership only on demand.
    int64_t delta = write ? 0 : int64_t(actual) - h.last;
    for (unsigned head = 0; head < heads; ++head) {
      if (head >= 2 && h.prev == unknown) continue;
      auto key = context(head, h);
      auto& e = table[head][hash(key) % slots];
      if (e.tag == key && e.evidence >= 2) {
        auto& weight = stream.weights[head];
        weight = std::clamp(int(weight) + (e.delta == delta ? 1 : -3), -6, 6);
      }
      e.train(key, delta);
    }
  }
  uint32_t choose(const Stream& stream, History h, size_t pages) const {
    int best = 0, second = 0;
    uint32_t target = unknown;
    for (unsigned head = 0; head < heads; ++head) {
      if (head >= 2 && h.prev == unknown) continue;
      auto key = context(head, h);
      const auto& e = table[head][hash(key) % slots];
      if (e.tag != key || e.evidence < 2) continue;
      auto page = int64_t(h.last) + e.delta;
      if (!e.delta || page < 0 || uint64_t(page) >= pages) continue;
      int score = 2 * e.evidence + stream.weights[head] + (head == 2 ? 1 : 0);
      if (page == target) best = std::max(best, score);
      else if (score > best) { second = best; best = score; target = uint32_t(page); }
      else second = std::max(second, score);
    }
    return best >= 4 && best >= second + 2 ? target : unknown;
  }
 public:
  std::atomic<uint64_t> observations{0}, evaluated{0}, correct{0};
  void setStream(uint32_t tid) {
    unsigned slot = hash(tid) % streams.size();
    if (slot != active || streams[slot].tid != tid) stopChain();
    active = slot;
    if (streams[slot].tid != tid) {
      streams[slot] = Stream{};
      streams[slot].tid = tid;
      streams[slot].weights = priorWeights;
    }
  }
  void reset() {
    streams[active].history = {};
    streams[active].censored = false;
    streams[active].shadow = unknown;
    stopChain();
  }
  void observe(uint32_t p, size_t pageCount, bool write = false) {
    auto& stream = streams[active];
    observations.fetch_add(1, std::memory_order_relaxed);
    if (!stream.censored) {
      if (stream.shadow != unknown) {
        evaluated.fetch_add(1, std::memory_order_relaxed);
        if (!write && stream.shadow == p) correct.fetch_add(1, std::memory_order_relaxed);
      }
      train(stream, p, write);
    }
    stream.shadow = unknown;
    stream.history = {stream.censored ? unknown : stream.history.last, p, write};
    stream.censored = false;
    count = next = 0;
    History h = stream.history;
    while (count < candidates.size()) {
      uint32_t guess = choose(stream, h, pageCount);
      if (guess == unknown || guess == p) break;
      if (!count) stream.shadow = guess;
      if (stream.audit) { --stream.audit; break; }
      if (!count && ++stream.eligible % 12 == 0) {
        stream.audit = 2;
        break;
      }
      candidates[count++] = guess;
      h = {h.last, guess};
    }
  }
  bool hasCandidate() const { return next < count; }
  uint32_t take() { return candidates[next++]; }
  void issued() { streams[active].censored = true; }
  void stopChain() { next = count; }
};

class PagerModelFormat {
  using Model = ContextualSuccessors;
  static constexpr unsigned headerBytes = 32, entryBytes = 18, scoreBytes = 5;
  static constexpr uint32_t maxEntries = Model::heads * Model::slots, maxScores = 4 * 1024 * 1024;
  static constexpr uint32_t magic = 0x4d504b55;
  static constexpr size_t logisticBytes = 8 + 91 * sizeof(float);
  static_assert(sizeof(float) == 4 && std::numeric_limits<float>::is_iec559);
  static void valid(bool condition) {
    if (!condition) throw std::runtime_error("invalid or incompatible pager model seed");
  }
  static void put(std::vector<uint8_t>& out, uint64_t value, unsigned bytes) {
    for (unsigned i = 0; i < bytes; ++i) { out.push_back(uint8_t(value)); value >>= 8; }
  }
  static uint64_t get(std::span<const uint8_t> bytes, size_t& pos, unsigned n) {
    valid(n <= bytes.size() - pos);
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
 public:
  static constexpr size_t maxBytes = headerBytes + size_t(maxEntries) * entryBytes +
                                     size_t(maxScores) * scoreBytes + logisticBytes + 4;
  template<class Score>
  static std::vector<uint8_t> save(const Model* model, bool ownership, uint32_t pageSize,
                                   uint32_t pages, Score score, const OwnershipLogistic* logistic = nullptr) {
    valid(!logistic || ownership);
    std::vector<uint8_t> out;
    uint32_t entries = 0, scores = 0;
    if (model) for (const auto& head : model->table)
      for (const auto& e : head) entries += e.evidence != 0;
    if (ownership) for (uint32_t i = 0; i < pages; ++i) {
      if (score(i) && ++scores > maxScores) throw std::runtime_error("pager model exceeds seed score limit");
    }
    out.reserve(headerBytes + size_t(entries) * entryBytes + size_t(scores) * scoreBytes +
                (logistic ? logisticBytes : 0) + 4);
    for (uint32_t word : {magic, logistic ? 2u : 1u, uint32_t(bool(model)) + 2u * ownership,
                          pageSize, pages, entries, scores}) put(out, word, 4);
    for (unsigned head = 0; head < Model::heads; ++head) {
      int sum = 0, count = 0;
      if (model) for (const auto& stream : model->streams) {
        if (stream.tid != Model::unknown) { sum += stream.weights[head]; ++count; }
      }
      int prior = count ? sum / count : model ? model->priorWeights[head] : 0;
      put(out, prior + 6, 1);
    }
    if (model) for (unsigned h = 0; h < Model::heads; ++h) for (const auto& e : model->table[h]) {
      if (!e.evidence) continue;
      put(out, h, 1); put(out, e.evidence, 1); put(out, e.tag, 8);
      put(out, e.delta >= 0 ? 2 * e.delta : -2 * e.delta - 1, 8);
    }
    if (ownership) for (uint32_t i = 0; i < pages; ++i) {
      auto value = score(i);
      if (value) { put(out, i, 4); put(out, value + 3, 1); }
    }
    if (logistic) {
      put(out, logistic->trainingCount, 8);
      for (float weight : logistic->weights) put(out, std::bit_cast<uint32_t>(weight), 4);
    }
    put(out, crc(out), 4);
    return out;
  }

  template<class SetScore>
  static uint32_t restore(std::span<const uint8_t> bytes, Model* model, bool ownership,
                          uint32_t pageSize, uint32_t pages, SetScore setScore,
                          OwnershipLogistic* logistic = nullptr, bool* restoredHead = nullptr) {
    valid(bytes.size() >= headerBytes + 4 && bytes.size() <= maxBytes);
    size_t pos = 0, checksum = bytes.size() - 4;
    valid(get(bytes, pos, 4) == magic);
    auto version = get(bytes, pos, 4);
    valid((version == 1 || (version == 2 && ownership && logistic)) &&
          get(bytes, pos, 4) == uint32_t(bool(model)) + 2u * ownership &&
          get(bytes, pos, 4) == pageSize && get(bytes, pos, 4) == pages);
    auto entries = get(bytes, pos, 4), scores = get(bytes, pos, 4);
    valid(entries <= maxEntries && (model || !entries) && scores <= std::min(pages, maxScores) &&
          (ownership || !scores) && checksum == headerBytes + entries * entryBytes + scores * scoreBytes +
                                                 (version == 2 ? logisticBytes : 0));
    size_t end = checksum;
    valid(get(bytes, end, 4) == crc(bytes.first(checksum)));
    std::array<int8_t, Model::heads> weights{};
    for (auto& w : weights) {
      int weight = int(get(bytes, pos, 1)) - 6;
      valid(weight >= -6 && weight <= 6 && (model || weight == 0));
      w = int8_t(weight);
    }
    decltype(Model::table) table{};
    for (uint32_t i = 0; i < entries; ++i) {
      auto head = get(bytes, pos, 1), evidence = get(bytes, pos, 1);
      auto tag = get(bytes, pos, 8), zigzag = get(bytes, pos, 8);
      valid(head < Model::heads && evidence && evidence <= 7 && (tag >> 32) <= 1 &&
            zigzag < 2 * uint64_t(pages) - 1);
      auto feature = uint32_t(tag);
      valid((head != 0 || feature < pages) && (head != 1 || feature < 64) &&
            (head != 2 || feature < 4096));
      auto& e = table[head][Model::hash(tag) % Model::slots];
      valid(!e.evidence);
      e.tag = tag;
      e.delta = zigzag & 1 ? -int64_t(zigzag / 2) - 1 : int64_t(zigzag / 2);
      e.evidence = uint8_t(evidence);
    }
    size_t startScores = pos;
    uint32_t previous = 0;
    for (uint32_t i = 0; i < scores; ++i) {
      auto page = get(bytes, pos, 4), score = get(bytes, pos, 1);
      valid(page < pages && (!i || page > previous) && score <= 8 && score != 3);
      previous = uint32_t(page);
    }
    OwnershipLogistic restored;
    if (version == 2) {
      restored.trainingCount = get(bytes, pos, 8);
      for (float& weight : restored.weights) {
        weight = std::bit_cast<float>(uint32_t(get(bytes, pos, 4)));
        valid(std::isfinite(weight) && std::abs(weight) <= std::numeric_limits<float>::max() / 8);
      }
    }
    if (logistic) *logistic = restored;
    if (restoredHead) *restoredHead = version == 2;
    if (model) { model->table = table; model->priorWeights = weights; }
    pos = startScores;
    for (uint32_t i = 0; i < scores; ++i) {
      auto page = get(bytes, pos, 4);
      setScore(uint32_t(page), int8_t(int(get(bytes, pos, 1)) - 3));
    }
    return uint32_t(entries + scores);
  }
};
