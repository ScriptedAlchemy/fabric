#!/bin/sh
set -eu
cd "${1:?usage: setup.sh historical-stage}"
printf "%s  %s\n" 85de8d185f1e4c85c0f873519da8f37ebf40307e2b12c3a75b1c7a206345ff0b native/pager.cc | sha256sum --check --status
d=$(mktemp -d hotbox-trial.XXXXXXXX)
trap 'rm -rf -- "$d"' EXIT
# Build a separate manifest so the staged historical remote stays intact.
cp -al dist/node "$d/node"
rm "$d/node/native/manifest.json" "$d/node/native/linux-arm64/pager.node"
python3 - "$d" <<'PY'
from pathlib import Path
import sys
d=Path(sys.argv[1]);s=Path('native/pager.cc').read_text()
for key,addition in [
('  const unsigned windowLimit;', '''
  const bool trialThrottle = std::getenv("FABRIC_TRIAL_THROTTLE") && std::string(std::getenv("FABRIC_TRIAL_THROTTLE")) == "1";
  unsigned trialFaults=0, trialPeer=0, trialStable=0, trialAnchor=257;
  unsigned trialPauses=0, trialResumes=0, trialSuppressed=0;
  bool trialPaused=false;
  void observeTrial(bool peer) {
    trialPeer += unsigned(peer);
    if (++trialFaults != 256) return;
    unsigned gap = trialAnchor > trialPeer ? trialAnchor-trialPeer : trialPeer-trialAnchor;
    if (gap > 8) {
      trialResumes += unsigned(trialPaused);
      trialPaused=false; trialStable=1; trialAnchor=trialPeer;
    } else if (++trialStable >= 3 && !trialPaused) {
      trialPaused=true; ++trialPauses;
    }
    trialFaults=trialPeer=0;
  }
'''),
('    bool needsPeer = missing || (p.owner == SHARED && access == WRITE);','\n    observeTrial(needsPeer);'),
('    if (sequential < 3 || output.size() > 1) return;', '\n    if (trialThrottle && trialPaused) { ++trialSuppressed; return; }'),
('        queue(QUIESCED, 0);','\n        fprintf(stderr,"TRIAL primary=%u enabled=%u pauses=%u resumes=%u suppressed=%u prefetched=%llu\\n", unsigned(primary),unsigned(trialThrottle),trialPauses,trialResumes,trialSuppressed,(unsigned long long)prefetched.load());')]:
 assert s.count(key)==1
 s=s.replace(key,key+addition)
(d/'pager.cc').write_text(s)
PY
c++ -std=c++20 -O2 -shared -fPIC -pthread -Iinclude/node -Inative "$d/pager.cc" -libverbs -o "$d/node/native/linux-arm64/pager.node"
python3 - "$d" <<'PY'
import json,sys,hashlib,pathlib
d=pathlib.Path(sys.argv[1]); m=json.loads(pathlib.Path("dist/node/native/manifest.json").read_text());m["linux-arm64"]["pager"]["sha256"]=hashlib.sha256((d/"node/native/linux-arm64/pager.node").read_bytes()).hexdigest();(d/"node/native/manifest.json").write_text(json.dumps(m))
PY
rm "$d/pager.cc"
trap - EXIT
printf "%s\n" "$d"
