#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>

class OwnershipLogistic {
  static uint32_t hashIndex(uint32_t page) { return 2 + ((page * 2654435761u) >> 26); }
  static uint32_t regionIndex(uint32_t page) { return 66 + page % 16; }
  static unsigned scoreIndex(int score) { return 82 + (score + 3); }
 public:
  std::array<float, 91> weights{};
  uint64_t trainingCount = 0;

  float predict(uint32_t page, int score) const {
    float logit = weights[0] + weights[1] * (float(score) / 5.0f);
    logit += weights[hashIndex(page)];
    logit += weights[regionIndex(page)];
    logit += weights[scoreIndex(score)];
    return 1.0f / (1.0f + std::exp(-std::clamp(logit, -16.0f, 16.0f)));
  }

  void train(uint32_t page, int score, bool wrote) {
    float change = 0.03f * (float(wrote) - predict(page, score));
    weights[0] += change;
    weights[1] += change * (float(score) / 5.0f);
    weights[hashIndex(page)] += change;
    weights[regionIndex(page)] += change;
    weights[scoreIndex(score)] += change;
    if (trainingCount != UINT64_MAX) ++trainingCount;
  }
};
