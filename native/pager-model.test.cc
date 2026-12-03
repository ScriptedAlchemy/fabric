#include "pager-model.h"
#include <cassert>
#include <cstring>

using Bytes = std::vector<uint8_t>;
using Scores = std::array<int8_t, 64>;

static void put(Bytes& bytes, uint64_t value, unsigned count) {
  for (unsigned i = 0; i < count; ++i) bytes.push_back(uint8_t(value >> (i * 8)));
}

static void seal(Bytes& bytes) {
  uint32_t crc = UINT32_MAX;
  for (uint8_t x : bytes) {
    crc ^= x;
    for (unsigned bit = 0; bit < 8; ++bit) crc = crc & 1 ? (crc >> 1) ^ 0xedb88320u : crc >> 1;
  }
  put(bytes, ~crc, 4);
}

static Bytes legacy(unsigned version, const OwnershipLogistic& model) {
  // Old serializer: read pages 1 and 7, two transition records and two ownership scores.
  Bytes b;
  for (uint32_t w : {0x4d504b55u, version, 3u, 65536u, 64u, 2u, 2u}) put(b, w, 4);
  b.insert(b.end(), 4, 6);
  for (uint8_t head : {0, 1}) {
    b.push_back(head);
    b.push_back(1);
    put(b, 1, 8);
    put(b, 12, 8);
  }
  put(b, 7, 4); b.push_back(8);
  put(b, 12, 4); b.push_back(1);
  if (version == 2) {
    put(b, model.trainingCount, 8);
    for (unsigned i = 0; i < 91; ++i) put(b, std::bit_cast<uint32_t>(model.weights[i]), 4);
  }
  seal(b);
  const uint8_t oldCrc[2][4] = {{0x80, 0x07, 0x29, 0x20}, {0xac, 0xd0, 0xf1, 0xa4}};
  assert(!std::memcmp(b.data() + b.size() - 4, oldCrc[version - 1], 4));
  return b;
}

static void same(const OwnershipLogistic& actual, const OwnershipLogistic& expected) {
  assert(actual.trainingCount == expected.trainingCount);
  assert(!std::memcmp(actual.weights.data(), expected.weights.data(), sizeof(expected.weights)));
}

int main() {
  OwnershipLogistic original;
  original.trainingCount = 4294967303ull;
  for (unsigned i = 0; i < 91; ++i) original.weights[i] = float(int(i) - 45) / 64;
  Scores expected{};
  expected[7] = 5;
  expected[12] = -2;
  const auto combined = legacy(2, original);
  OwnershipLogistic restored;
  Scores decoded{};
  bool hadHead = false;
  auto load = [&](const Bytes& b) {
    return PagerModelFormat::restore(b, true, 65536, 64,
        [&](uint32_t p, int8_t s) { decoded[p] = s; }, &restored, &hadHead);
  };
  assert(load(legacy(1, original)) == 2 && !hadHead && decoded == expected);
  same(restored, OwnershipLogistic{});
  assert(load(combined) == 2 && hadHead && decoded == expected);
  same(restored, original);
  auto score = [&](uint32_t p) { return expected[p]; };
  const auto migrated = PagerModelFormat::save(65536, 64, score, restored);
  assert(migrated.size() == combined.size() - 36 + (OwnershipLogistic::count - 91) * 4 && migrated[4] == 3 && migrated[8] == 2 && migrated[20] == 0);
  decoded = {};
  restored = {};
  assert(load(migrated) == 2 && hadHead && decoded == expected);
  same(restored, original);
  for (unsigned i = 0; i < 100; ++i) {
    unsigned page = (i * 17) % expected.size();
    assert(restored.predict(page, decoded[page]) == original.predict(page, expected[page]));
    original.train(page, expected[page], i % 3 == 0);
    restored.train(page, decoded[page], i % 3 == 0);
    same(restored, original);
  }

  // A rejected import must neither install feature scores nor replace the learned head.
  auto reject = [&](Bytes b) {
    decoded.fill(-1);
    hadHead = false;
    try { load(b); assert(false); } catch (const std::runtime_error&) {}
    same(restored, original);
    assert(!hadHead && std::all_of(decoded.begin(), decoded.end(), [](int n) { return n == -1; }));
  };
  auto damage = [&](size_t offset, uint8_t value) {
    Bytes b(combined.begin(), combined.end() - 4);
    b[offset] = value;
    seal(b);
    reject(b);
  };
  auto truncated = combined;
  truncated.pop_back();
  reject(truncated);
  auto badCrc = combined;
  badCrc.back() ^= 1;
  reject(badCrc);
  damage(4, 4);     // unsupported version
  damage(8, 2);     // legacy records without their presence flag
  damage(12, 1);    // incompatible page size
  damage(28, 13);   // out-of-range legacy prior
  damage(50, 0);    // duplicate historical head/slot
  damage(68, 64);   // out-of-range feature page
  damage(77, 3);    // encoded zero is not a sparse feature
  Bytes nonfinite(combined.begin(), combined.end() - 4);
  nonfinite[86] = 0;
  nonfinite[87] = 0;
  nonfinite[88] = 0xc0;
  nonfinite[89] = 0x7f;
  seal(nonfinite);
  reject(nonfinite);

  // Context-only v1 had no ownership state. Accept it as an untrained ownership model.
  Bytes oldOnly(combined.begin(), combined.begin() + 68);
  oldOnly[4] = 1; oldOnly[8] = 1; oldOnly[24] = 0;
  seal(oldOnly);
  assert(load(oldOnly) == 0 && !hadHead);
  same(restored, OwnershipLogistic{});
  OwnershipLogistic costs;
  assert(costs.writeThreshold(7) == .80f);
  costs.trainGrant(7, false, 120);
  costs.trainGrant(7, true, 900);
  assert(costs.writeThreshold(7) == .80f);
  costs.trainGrant(8, false, 900);
  costs.trainGrant(8, true, 100);
  assert(costs.writeThreshold(8) == .90f);
  for (int i = 0; i < 160; ++i) costs.trainGrant(8, true, 900);
  assert(costs.writeThreshold(8) == .80f);
  costs.weights[OwnershipLogistic::costBase] = -1;
  try { PagerModelFormat::save(65536, 64, score, costs); assert(false); }
  catch (const std::runtime_error&) {}
  expected[7] = 6;
  try { PagerModelFormat::save(65536, 64, score, original); assert(false); }
  catch (const std::runtime_error&) {}
}
