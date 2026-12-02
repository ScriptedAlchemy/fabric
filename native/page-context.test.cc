#include "page-context.h"
#include <cassert>

int main() {
  ContextualSuccessors model;
  unsigned switched = 0, previous = 0;
  for (unsigned epoch = 0; epoch < 120; ++epoch) {
    for (unsigned stream = 0; stream < 2; ++stream) {
      model.setStream(stream);
      uint32_t target = 20 + 10 * stream + (epoch >= 60 ? 3 : 0);
      model.observe(stream + 1, 64, true);
      model.observe(10, 64);
      if (model.hasCandidate() && model.take() == target) {
        if (epoch >= 64) ++switched;
        else if (epoch >= 4 && epoch < 60) ++previous;
      }
      model.observe(target, 64);
    }
  }
  // Each stable interval contains 112 opportunities, including audit windows.
  assert(previous * 3 >= 112 * 2 && switched * 3 >= 112 * 2);
  assert(model.evaluated > 150 && model.correct * 10 >= model.evaluated * 9);

  // A read installed by speculation can hide intermediate demand observations.
  // The next visible fault cannot label that prediction as a hit or a miss.
  model.setStream(0);
  model.observe(1, 64, true);
  model.observe(10, 64);
  model.issued();
  auto evaluated = model.evaluated.load();
  model.observe(42, 64);
  assert(model.evaluated == evaluated);

  std::array<int8_t, 64> scores{};
  scores[7] = 5; scores[12] = -2;
  auto save = [&](const ContextualSuccessors& m) {
    return PagerModelFormat::save(&m, true, 65536, 64, [&](uint32_t p) { return scores[p]; });
  };
  auto seed = save(model);
  ContextualSuccessors restored;
  std::array<int8_t, 64> decoded{};
  auto restore = [&](const std::vector<uint8_t>& bytes, uint32_t pages = 64) {
    return PagerModelFormat::restore(bytes, &restored, true, 65536, pages,
                                    [&](uint32_t p, int8_t score) { decoded[p] = score; });
  };
  assert(restore(seed) > 2 && decoded == scores);
  assert(save(restored) == seed);
  assert(!restored.hasCandidate() && restored.observations == 0);
  restored.setStream(581);
  restored.observe(1, 64, true);
  restored.observe(10, 64);
  assert(restored.hasCandidate() && restored.take() == 23);

  auto rejects = [&](const auto& data, unsigned pages = 64) {
    try { restore(data, pages); } catch (const std::runtime_error&) { return true; }
    return false;
  };
  auto damaged = seed;
  damaged[32] ^= 0x80;
  assert(rejects(damaged) && rejects(seed, 63));
  damaged = seed; damaged.pop_back();
  assert(rejects(damaged));
  // The checksum is correct, but the ownership score is out of range.
  scores[7] = 6;
  assert(rejects(save(model)) && decoded[7] == 5);

  scores[7] = 5;
  OwnershipLogistic logistic;
  bool hadHead = true;
  auto restoreLogistic = [&](const auto& bytes, OwnershipLogistic& target) {
    return PagerModelFormat::restore(bytes, &restored, true, 65536, 64,
        [&](uint32_t p, int8_t score) { decoded[p] = score; }, &target, &hadHead);
  };
  assert(restoreLogistic(seed, logistic) > 2 && !hadHead && decoded == scores);
  assert(logistic.trainingCount == 0 && logistic.predict(7, 5) == 0.5f);
  logistic.train(7, 5, true);
  const unsigned bucket = 2u + ((7u * 2654435761u) >> 26);
  for (unsigned i = 0; i < logistic.weights.size(); ++i) {
    bool active = i == 0 || i == 1 || i == bucket || i == 73 || i == 90;
    assert(logistic.weights[i] == (active ? 0.015f : 0.0f));
  }
  for (unsigned i = 0; i < 100; ++i) {
    logistic.train(7, 5, true);
    logistic.train(11, -3, false);
  }
  assert(logistic.predict(7, 5) > 0.80f && logistic.predict(11, -3) < 0.20f);
  auto upgraded = [&] { return PagerModelFormat::save(&model, true, 65536, 64,
        [&](uint32_t p) { return scores[p]; }, &logistic); };
  auto v2 = upgraded();
  assert(v2.size() == seed.size() + 372 && v2[4] == 2);
  OwnershipLogistic replay;
  assert(restoreLogistic(v2, replay) > 2 && hadHead);
  assert(decoded == scores && replay.weights == logistic.weights && replay.trainingCount == 201);
  assert(replay.predict(7, 5) == logistic.predict(7, 5));
  assert(save(restored) == seed);
  logistic.weights[2] = std::numeric_limits<float>::quiet_NaN();
  bool rejected = false;
  try { restoreLogistic(upgraded(), replay); } catch (const std::runtime_error&) { rejected = true; }
  assert(rejected && std::isfinite(replay.weights[2]));
}
