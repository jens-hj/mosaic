#!/usr/bin/env bash
set -euo pipefail

exec python3 scripts/platform/scenarios.py dump build
