#pragma once
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstddef>

// Each expert predicts a delta. Only uninterrupted demand observations train it:
// installing a read-only speculative copy hides subsequent reads from userfaultfd.
class ContextualSuccessors {
  static constexpr unsigned heads = 4, slots = 512;
  static constexpr uint32_t unknown = UINT32_MAX;
  struct History { uint32_t prev = unknown, last = unknown; };
  struct Stream {
    uint32_t tid = unknown;
    History history;
    std::array<int8_t, heads> weights{};
    unsigned eligible = 0, audit = 0;
    bool censored = false;
  };
  struct Entry {
    uint64_t tag = UINT64_MAX;
    int64_t delta = 0;
    uint8_t evidence = 0;
    void train(uint64_t key, int64_t observed) {
      if (key != tag || !evidence) {
        tag = key; delta = observed; evidence = 1;
      } else if (delta == observed) {
        evidence = std::min(7, evidence + 1);
      } else {
        evidence = evidence > 2 ? evidence - 2 : 0;
      }
    }
  };
  std::array<std::array<Entry, slots>, heads> table{};
  std::array<Stream, 64> streams{};
  unsigned active = 0, count = 0, next = 0;
  std::array<uint32_t, 2> candidates{};

  static unsigned hash(uint64_t key) {
    key ^= key >> 30;
    key *= 0xbf58476d1ce4e5b9ULL;
    key ^= key >> 27;
    key *= 0x94d049bb133111ebULL;
    return unsigned(key ^ (key >> 31));
  }
  static uint64_t context(unsigned head, History h) {
    switch (head) {
      case 0: return h.last;
      case 1: return h.last % 64;
      case 2: return (h.prev % 64) * 64 + h.last % 64;
      default: return uint32_t(h.last - h.prev);
    }
  }
  void train(Stream& stream, uint32_t actual) {
    auto h = stream.history;
    if (h.last == unknown || actual == h.last) return;
    int64_t delta = int64_t(actual) - h.last;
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
  void setStream(uint32_t tid) {
    unsigned slot = hash(tid) % streams.size();
    if (slot != active || streams[slot].tid != tid) stopChain();
    active = slot;
    if (streams[slot].tid != tid) {
      streams[slot] = Stream{};
      streams[slot].tid = tid;
    }
  }
  void reset() {
    streams[active].history = {};
    streams[active].censored = false;
    stopChain();
  }
  void observe(uint32_t p, size_t pageCount) {
    auto& stream = streams[active];
    if (!stream.censored) train(stream, p);
    stream.history = {stream.censored ? unknown : stream.history.last, p};
    stream.censored = false;
    count = next = 0;
    if (stream.audit) { --stream.audit; return; }
    History h = stream.history;
    while (count < candidates.size()) {
      uint32_t guess = choose(stream, h, pageCount);
      if (guess == unknown || guess == p) break;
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
