#!/usr/bin/env python3
"""Compare the facts that README.md and AGENTS.md state with the source they describe."""

from __future__ import annotations

import pathlib
import re
import runpy
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
errors: list[str] = []


def read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def find(path: str, pattern: str) -> str:
    """The only value that `pattern` captures in the file."""
    values = set(re.findall(pattern, read(path), re.M))
    if len(values) != 1:
        raise SystemExit(f"check-docs: expected one value for {pattern!r} in {path}, found {sorted(values)}")
    return values.pop()


def same(what: str, *places: tuple[str, str]) -> str:
    values = {path: find(path, pattern) for path, pattern in places}
    if len(set(values.values())) != 1:
        errors.append(f"{what} differs: {values}")
    return next(iter(values.values()))


def binaries() -> int:
    """`just build` runs `_generate` first. The build in a loop runs once per app in views.txt. Libraries have no main."""
    views = [line.split()[0] for line in read("scripts/views.txt").splitlines()]
    apps = sum((ROOT / "examples" / name / "main.blood").exists() for name in views)
    count = 0
    for recipe in ("_generate", "build"):
        body = re.search(rf"^{recipe}:.*\n((?:[ \t]+.*\n)+)", read("justfile"), re.M)[1]
        for line in body.splitlines():
            if "blood build" in line:
                count += apps if "scripts/views.txt" in line else 1
    return count


members = re.findall(r'^\s*"((?:packages|tools|examples)/\w+)",', read("workspace.blood"), re.M)
kinds = {kind: sum(m.startswith(kind) for m in members) for kind in ("packages", "tools", "examples")}
blood = same(
    "Blood version",
    ("flake.nix", r'bloodVersion = "([^"]+)"'),
    ("workspace.blood", r'toolchain: "([^"]+)"'),
    ("tools/mosaic_cli/init.blood", r'toolchain: \\"(\d+\.\d+\.\d+)\\"'),
    ("tools/mosaic_cli/doctor.blood", r'blood (\d+\.\d+\.\d+)'),
    ("tools/install/install.sh", r'(?:[Bb]lood |blood/releases/tag/v|toolchain (?:install|default) )(\d+\.\d+\.\d+)'),
    ("tools/install/install.ps1", r'(?:Install Blood |blood/releases/tag/v)(\d+\.\d+\.\d+)'),
    ("scripts/windows-deps.ps1", r'blood/releases/download/v(\d+\.\d+\.\d+)'),
    (".agents/skills/blood/SKILL.md", r'^\s*ver=(\d+\.\d+\.\d+)$'),
)
same("CLI version", ("nix/lib.nix", r'version = "([^"]+)"'), ("tools/mosaic_cli/main.blood", r'version: "mosaic ([^"]+)"'))
web_abi = same(
    "web ABI",
    ("packages/mosaic_web/stream.blood", r"\bWEB_ABI_VERSION: \w+ = (\d+)"),
    ("web/mosaic_stream.js", r"\bABI_VERSION = (\d+)"),
)

# What a document may say about a fact, and the value the source gives it.
FACTS = [
    (r"(\d+) WGSL shaders", len(runpy.run_path(str(ROOT / "scripts/sync-shaders.py"))["SHADER_MAP"])),
    (r"(\d+) native binaries", binaries()),
    (r"(\d+) native examples", len(list((ROOT / "examples").glob("*/main.blood")))),
    (r"(\d+) conformance checks", same(
        "self-test count",
        ("examples/platform_probe/selftest.blood", r"EXPECTED_CHECKS: u64 = (\d+)"),
        ("scripts/test-headless.py", r"SELFTEST executed=(\d+) failed=0"),
    )),
    (r"(\d+) members", len(members)),
    (r"(\d+) packages\b", kinds["packages"]),
    (r"(\d+) tools\b", kinds["tools"]),
    (r"(\d+) examples\b", kinds["examples"]),
    (r"web ABI version (\d+)", web_abi),
    (r"hot ABI version (\d+)", find("packages/mosaic_hot/hot.blood", r"\bABI_VERSION: u64 = (\d+)")),
    (r"Blood[^\n`]{0,60}`v(\d[\d.]*)`", blood),
    (r"(?:Blood[ -]v?|blood/releases/tag/v)(\d+\.\d+\.\d+)", blood),
    (r"`wgpu-native` `v(\d[\d.]*)`", find("flake.nix", r'wgpuVersion = "([^"]+)"')),
    (r"AccessKit `(\d[\d.]*)`", find("flake.nix", r'accesskitVersion = "([^"]+)"')),
]
recipes = set(re.findall(r"^([a-z][\w-]*)(?: [^:\n]+)?:(?!=)", read("justfile"), re.M))

for doc in ("README.md", "AGENTS.md"):
    text = read(doc)
    for pattern, expected in FACTS:
        stated = re.findall(pattern, text)
        if not stated and doc == "README.md":
            errors.append(f"{doc}: nothing matches {pattern!r}")
        errors += [f"{doc}: {pattern!r} says {value}, but it is {expected}" for value in stated if value != str(expected)]
    for recipe in sorted(set(re.findall(r"(?:`|-c |-c 3 )just ([\w-]+)", text)) - recipes):
        errors.append(f"{doc}: there is no recipe `just {recipe}`")
    for path in sorted(set(re.findall(r"`((?:packages|tools|examples|scripts|nix|web|\.github|\.agents)/[^`\s*]+)`", text))):
        if not (ROOT / path).exists():
            errors.append(f"{doc}: {path} does not exist")

for name in ("mosaic", "mosaic_compile", "mosaic_preview"):
    for path in ("justfile", "nix/lib.nix", "tools/install/stage.sh", ".github/workflows/release.yml"):
        if not re.search(rf"build/{name}\b", read(path)):
            errors.append(f"{path}: missing build/{name}")

errors += [f"README.md: does not mention `{member}`" for member in members if f"`{member}`" not in read("README.md")]

if errors:
    sys.exit("\n".join(f"check-docs: {error}" for error in errors))
print(f"check-docs: README.md and AGENTS.md match the source ({len(FACTS)} facts, {len(members)} members)")
