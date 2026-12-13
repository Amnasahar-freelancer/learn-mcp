#!/usr/bin/env bash
# Step 17: the architecture check that CI runs on every push. The rules and
# what they cannot catch are in scripts/check-architecture.mjs and
# ARCHITECTURE.md. Exit 1 = a rule is broken, 2 = the check could not run.
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/check-architecture.mjs
