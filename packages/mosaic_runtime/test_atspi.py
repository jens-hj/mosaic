"""Compatibility entry point for the shared platform scenarios."""

import os
from pathlib import Path
import sys

if __name__ == "__main__":
    runner = Path(__file__).resolve().parents[2] / "scripts/platform/scenarios.py"
    os.execv(sys.executable, [sys.executable, runner, "accessibility", *sys.argv[1:]])
