#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

class OwnershipLogistic {
  static uint32_t hashIndex(uint32_t page) { return 2 + ((page * 2654435761u) >> 26); }
  static uint32_t regionIndex(uint32_t page) { return 66 + page % 16; }
  static unsigned scoreIndex(int score) { return 82 + (score + 3); }
  static unsigned interaction(uint32_t page, uint8_t context) {
    return 155 + (((page >> 2) * 2654435761u ^ (uint32_t(context) * 2246822519u)) >> 22);
  }
 public:
  static constexpr unsigned count = 1307, costBase = 1179;
  std::array<float, count> weights{};
  void trainGrant(uint8_t context, bool upgrade, float micros) {
    const float sample = std::clamp(micros, 1.0f, 1'000'000.0f);
    auto& estimate = weights[costBase + 2 * context + unsigned(upgrade)];
    estimate = estimate > 0 ? estimate + (sample - estimate) / 16 : sample;
  }
  float writeThreshold(uint8_t context) const {
    const float fetch = weights[costBase + 2 * context], upgrade = weights[costBase + 2 * context + 1];
    if (!(fetch > 0 && upgrade > 0)) return .80f;
    // A useful exclusive grant saves an upgrade. An unnecessary one can force
    // a peer to fetch the page again. Only veto baseline speculation.
    return std::max(.80f, fetch / (fetch + upgrade));
  }
  uint64_t trainingCount = 0;

  float predict(uint32_t page, int score, uint8_t context = 0) const {
    float logit = weights[0] + weights[1] * (float(score) / 5.0f);
    logit += weights[hashIndex(page)];
    logit += weights[regionIndex(page)];
    logit += weights[scoreIndex(score)];
    logit += weights[91 + context];
    logit += weights[interaction(page, context)];
    return 1.0f / (1.0f + std::exp(-std::clamp(logit, -16.0f, 16.0f)));
  }

  void train(uint32_t page, int score, bool wrote, uint8_t context = 0) {
    float change = 0.03f * (float(wrote) - predict(page, score, context));
    weights[0] += change;
    weights[1] += change * (float(score) / 5.0f);
    weights[hashIndex(page)] += change;
    weights[regionIndex(page)] += change;
    weights[scoreIndex(score)] += change;
    weights[91 + context] += change;
    weights[interaction(page, context)] += change;
    if (trainingCount != UINT64_MAX) ++trainingCount;
  }
};
