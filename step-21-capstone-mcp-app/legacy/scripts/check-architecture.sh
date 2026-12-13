#!/usr/bin/env bash
# Runs the architecture check. CI calls the Node script directly; this wrapper is
# here for the learner and for shells that expect a .sh file.
set -euo pipefail
node "$(dirname "$0")/check-architecture.mjs"
