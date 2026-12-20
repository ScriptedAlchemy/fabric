---
name: principle-prove-it-works
description: "Apply after completing a task, before declaring done. Verify against the real artifact (run the feature, read the actual value, inspect the diff), not a proxy, self-report, or 'it compiles.'"
---

# Prove It Works

Verify every output by checking the real thing directly: run the feature, read the actual value, inspect the diff. Proxies (file mtimes, self-reports, cached output, "it compiles") do not count. When a check fails, suspect the observation method before the system.

If a test skips for a missing capability, run it on a capable host before claiming coverage. For a specific path such as RDMA or a native guest, use a receipt or counters to show which path carried the work. Check the result and compare source and destination hashes for byte transfers. A fallback proves only the path it took.

When CI ships a separate build, compare its artifact digests with the ones you tested. Limit the claim to the tested build unless the digests match.

Script the check when you can. A deterministic script that reruns the comparison beats a one-time look. Keep its output where the human can see it, and commit it only when the trail must be auditable later.
