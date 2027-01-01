// The CI audit runs a standalone copy from the base commit. No imports from head.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const path = "perf/ratchet.json",
    history = "perf/history.jsonl";
const metrics =
    "wakes passes page_reloads logical_attachment_bytes copy_bytes upload_bytes draws submits texture_bytes_peak wasm_calls captures tiles abi_cmds layout_settles".split(
        " ",
    );
const closed = (value, keys) => assert.deepEqual(Object.keys(value).sort(), [...keys].sort());
const positive = (v) => assert(Number.isSafeInteger(v) && v >= 0, "invalid total " + v);
const reason = (v) => assert(typeof v === "string" && v.trim() && !/placeholder/i.test(v), "missing reason");
export function validate(data) {
    closed(data, ["schema", "anchors", "timing_reference", "workloads"]);
    assert.equal(data.schema, 1);
    assert(Object.keys(data.workloads).length && Object.keys(data.anchors).length);
    for (const [k, v] of Object.entries(data.workloads)) {
        assert.match(k, /^web-node:[a-z-]+\/[a-z-]+$/);
        closed(v, ["digest", "presents", "max"]);
        assert.match(v.digest, /^(?!0+$)[a-f0-9]{64}$/);
        positive(v.presents);
        closed(v.max, metrics);
        Object.values(v.max).forEach(positive);
    }
    for (const key of Object.keys(data.anchors)) assert.match(key, /^[a-z-]+\/[a-z-]+$/);
    for (const ref of [data.timing_reference, ...Object.values(data.anchors)]) {
        closed(ref, ["sha", "reason"]);
        assert.match(ref.sha, /^(?!0+$)[a-f0-9]{40}$/);
        reason(ref.reason);
    }
    return data;
}
function records(text) {
    if (!text) return [];
    assert(text.endsWith("\n"), "history needs final newline");
    return text
        .slice(0, -1)
        .split("\n")
        .map((line) => {
            const r = JSON.parse(line);
            assert.match(r.date, /^\d{4}-\d\d-\d\d$/);
            if (r.kind === "change") {
                closed(r, ["kind", "date", "key", "from", "to", "reason"]);
                reason(r.key);
                reason(r.reason);
            } else {
                const common = "kind date cycle base lesson evidence";
                closed(
                    r,
                    (
                        common +
                        (r.kind === "card"
                            ? " id title head builds claim verdict stage results reviewers reconsider_when supersedes"
                            : " outcome")
                    ).split(" "),
                );
                assert(["cycle", "card"].includes(r.kind));
                reason(r.lesson);
                assert.match(r.evidence.sha256, /^[a-f0-9]{64}$/);
                reason(r.evidence.path);
                if (r.kind === "card") {
                    assert(["accepted", "rejected", "dropped"].includes(r.verdict));
                    if (r.verdict !== "accepted") reason(r.reconsider_when);
                    assert.equal(r.builds.length, 2);
                    for (const result of r.results) {
                        for (const k of ["lane", "workload", "metric", "verdict"]) reason(result[k]);
                        assert(["counter", "desktop", "device"].includes(result.level));
                    }
                }
            }
            return r;
        });
}
export function audit(old, data, before, after) {
    validate(old);
    validate(data);
    assert(after.startsWith(before), "history rewritten");
    const changes = records(after.slice(before.length)).filter((r) => r.kind === "change");
    function change(key, from, to = null) {
        if (isDeepStrictEqual(from, to)) return;
        let current = from;
        for (const r of changes)
            if (r.key === key) {
                assert.deepEqual(r.from, current, "wrong from for " + key);
                current = r.to;
            }
        assert.deepEqual(current, to, "unrecorded change " + key);
    }
    change("timing_reference", old.timing_reference, data.timing_reference);
    for (const k of new Set([...Object.keys(old.anchors), ...Object.keys(data.anchors)]))
        change("anchors." + k, old.anchors[k] ?? null, data.anchors[k]);
    for (const [k, entry] of Object.entries(old.workloads)) {
        const next = data.workloads[k],
            prefix = "workloads." + k;
        if (!next) {
            change(prefix, entry);
            continue;
        }
        for (const f of ["presents", "digest"]) change(prefix + "." + f, entry[f], next[f]);
        for (const f of metrics)
            if (next.max[f] > entry.max[f]) change(prefix + ".max." + f, entry.max[f], next.max[f]);
    }
}
export function coverage(c) {
    Object.values(c).forEach(positive);
    for (const k of ["presents", "passes", "draws", "submits", "logical_attachment_bytes", "texture_bytes_peak"])
        assert(c[k] > 0, "zero coverage " + k);
}
export function compare(data, actual, log = console.log) {
    closed(actual, Object.keys(data.workloads));
    const next = structuredClone(data);
    for (const [k, { digest, presents, max }] of Object.entries(actual)) {
        const base = data.workloads[k];
        closed(max, metrics);
        coverage({ presents, ...max });
        for (const key of ["wasm_calls", "abi_cmds", "wakes"]) assert(max[key] > 0, "zero coverage " + key);
        assert.equal(digest, base.digest, k + " changed workload digest");
        assert.equal(presents, base.presents, k + " presents");
        for (const [m, value] of Object.entries(max)) {
            const limit = base.max[m];
            assert(value <= limit, k + " " + m + " " + value + " > " + limit);
            if (value < limit) log(k + " " + m + " slack " + (limit - value));
            next.workloads[k].max[m] = value;
        }
    }
    return next;
}
export async function measure() {
    const { workloads, digest } = await import("./workloads.mjs");
    const actual = {};
    for (const w of workloads.filter((w) => w.ratchet)) {
        const {
            totals: { presents, ...max },
        } = JSON.parse(
            execFileSync(process.execPath, ["scripts/perf/node.mjs", process.cwd(), w.id], { timeout: 30000 }),
        );
        actual["web-node:" + w.id] = { digest: digest(w), presents, max };
    }
    return actual;
}
async function main([mode = "--check", ref, ...rest]) {
    if (rest.length || !["--check", "--tighten", "--audit"].includes(mode) || (mode === "--audit") !== !!ref)
        throw Object.assign(Error("expected --check | --tighten | --audit BASE"), { exit: 2 });
    const data = validate(JSON.parse(readFileSync(path))),
        after = readFileSync(history, "utf8");
    records(after);
    if (mode === "--audit") {
        const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
        const base = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
        if (!git("ls-tree", base, "--", path)) return console.log("bootstrap");
        audit(JSON.parse(git("show", base + ":" + path)), data, git("show", base + ":" + history), after);
    } else {
        const next = compare(data, await measure());
        if (mode === "--tighten") writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
    }
    console.log("ratchet " + mode + " passed (" + Object.keys(data.workloads).length + " workloads)");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
    main(process.argv.slice(2)).catch((e) => {
        console.error(e.message);
        process.exitCode = e.exit ?? 1;
    });
