import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { audit, compare, validate } from "./ratchet.mjs";
import { counters, diff, pixels, idleCounters } from "./pixels.mjs";
import { isQuiet } from "./quiet.mjs";
import { eligibleCpus } from "./build.mjs";
import { coreNoise, image, idleWindow } from "./lanes.mjs";
import { delivered, expected, identity } from "./drive.mjs";
import { digest, workloads, validate as validateWorkload, lanes } from "./workloads.mjs";
import { counters as names } from "./record.mjs";
import { validateCard } from "./card.mjs";

const data = JSON.parse(readFileSync("perf/ratchet.json"));
const key = "web-node:landing/idle";
function caught(name, fn, pattern) {
    assert.throws(fn, (e) => {
        assert.match(e.message, pattern);
        console.log("CAUGHT " + name + " | " + e.message.split("\n")[0]);
        return true;
    });
}
test("quiet admission caps average pinned CPU load and checks each GPU sample and claim", () => {
    const sample = { gpu: 40, clock: "1: 500MHz *", claimed: false };
    const check = (busy, change) => isQuiet({ busy, samples: [sample, { ...sample, ...change }, sample] });
    assert.equal(check(0.30), true);
    assert.equal(check(0.301), false);
    assert.equal(check(0, { gpu: 41 }), false);
    assert.equal(check(0, { clock: undefined }), false);
    assert.equal(check(0, { claimed: true }), false);
});
test("every scripted move, sample time, release and wheel amount matters", () => {
    const held = new Map();
    const events = workloads.find((w) => w.id === "landing/touch-rest").trace;
    const samples = expected(
        events.map((e) => ({ ...e, timeStamp: e.at })),
        held,
    );
    assert.equal(held.size, 0);
    const drop = (index) => samples.filter((_, i) => i !== index);
    const m = samples.findIndex((s) => s[2] === 1);
    caught("last move with unchanged frame count", () => delivered(samples, drop(m), 160), /input/);
    caught(
        "release during animation",
        () => delivered(samples, drop(samples.findIndex((s) => s[2] === 2)), 224),
        /input/,
    );
    const late = structuredClone(samples);
    late[m][5] += 0.001;
    assert.throws(() => delivered(samples, late, 48), /input/);
    assert.throws(() => delivered([["push_wheel", 0, 0, 0, 1]], [["push_wheel", 0, 0, 0, 0]], 16), /input/);
});
test("one stale tick between matching checkpoints and signed optical limits", () => {
    const dir = mkdtempSync(tmpdir() + "/mosaic-diff-");
    try {
        const a = Buffer.from(Array.from({ length: 400 }, (_, i) => 100 + (i % 7))),
            b = Buffer.from(a);
        const frame = (v) => image(v, 10, 10, 4, dir);
        const x = frame(a);
        b[0] += 2;
        const y = frame(b);
        caught(
            "missed theme invalidation for one glass tick",
            () => pixels([x, y, x], [x, x, x], "strict", dir, []),
            /tick 1/,
        );
        for (const [label, edit, want] of [
            ["global +1 tint", (i) => 1, "fail"],
            ["one visible pixel +2", (i) => (i === 0 ? 2 : 0), "fail"],
            ["balanced one-level pattern", (i) => (i % 8 ? 1 : -1), "review"],
        ]) {
            const changed = Buffer.from(a);
            for (let i = 0; i < 400; i += 4) changed[i] += edit(i);
            const d = diff(a, changed);
            assert.equal(d.strict, "fail");
            assert.equal(d.lsb, want);
            console.log(
                "CAUGHT " + label + " | strict=" + d.strict + " lsb=" + d.lsb + " max=" + d.max + " area=" + d.area,
            );
        }
        b[0] -= 1;
        assert.equal(diff(a, b).lsb, "review");
        b[3]++;
        assert.equal(diff(a, b).lsb, "fail");
        caught("blank canvas", () => image(Buffer.alloc(400), 10, 10, 4), /blank/);
        caught("Canvas2D fallback", () => identity("webgpu", "canvas2d", "AMD", true), /identity/);
    } finally {
        rmSync(dir, { recursive: true });
    }
});
test("cross guards catch moved work, memory and idle callbacks", () => {
    const fault = (name, edit, pattern) => {
        const measured = structuredClone(data.workloads);
        edit(measured[key].max);
        caught(name, () => compare(data, measured), pattern);
    };
    fault(
        "extra pass and view switch",
        (m) => {
            m.passes++;
            m.page_reloads++;
        },
        /passes/,
    );
    fault(
        "fewer passes but +148 MB copies",
        (m) => {
            m.passes--;
            m.copy_bytes += 148000000;
        },
        /copy_bytes/,
    );
    fault(
        "shader copy",
        (m) => {
            m.copy_bytes--;
            m.passes++;
            m.logical_attachment_bytes += 1024;
        },
        /passes/,
    );
    fault(
        "shader attachment cost",
        (m) => {
            m.copy_bytes--;
            m.logical_attachment_bytes += 1024;
        },
        /logical_attachment_bytes/,
    );
    fault("unused full-page texture", (m) => (m.texture_bytes_peak += 393 * 852 * 9 * 4), /texture_bytes_peak/);
    fault("idle wake", (m) => m.wakes++, /wakes/);
    fault("record nothing", (m) => Object.keys(m).forEach((k) => (m[k] = 0)), /zero coverage/);
    assert.throws(() => counters({ presents: 4 }, { presents: 3 }, key), /presents/);
    assert.throws(() => counters({ presents: 4 }, { presents: 5 }, key), /presents/);
});
test("core profiles use a single PMU within the allowed CPU set", () => {
    assert.deepEqual(eligibleCpus(2, "0-15", "0-11"), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    assert.deepEqual(eligibleCpus(4, "0-6,9,12-18", "0-4,9,16"), [4, 9]);
    assert.deepEqual(eligibleCpus(2, "12-15", "0-11"), []);
    assert.deepEqual(eligibleCpus(2, "0-1,5-9", null), [5]);
});
test("PMU jitter is bounded independently of a lucky or noisy repeat", () => {
    const base = { checksum: 123, totals: { instructions: 112691878, heap_allocs: 818, buffer_copies: 401 } };
    const delta = (n) => ({ ...base.totals, instructions: base.totals.instructions + n });
    const noise = coreNoise(base, base);
    counters(base.totals, delta(177), "core:core/layout-leaf", null, noise);
    assert.throws(() => counters(base.totals, delta(10001), "core:core/layout-leaf", null, noise), /instructions/);
    assert.throws(() => coreNoise(base, { ...base, totals: delta(146000000) }), /unstable core instructions/);
    for (const k of ["heap_allocs", "buffer_copies"])
        assert.throws(() => coreNoise(base, { ...base, totals: { ...base.totals, [k]: 0 } }), /unstable core/);
});
test("idle measures the first quiet window and catches even one later wake", () => {
    const pair = "native-idle:app/landing";
    const startup = Array.from({ length: 73 }, (_, i) => 1 + i / 6);
    const sleeping = idleWindow(startup, 25);
    assert.equal(sleeping.idle_state, "settled");
    assert.equal(sleeping.start_s, 15);
    assert.equal(sleeping.totals.presents, 0);
    idleCounters(sleeping, idleWindow([1, 1.5], 30), pair);
    idleCounters(sleeping, idleWindow([...startup, 25], 30), pair);
    for (const wake of [15, 17, 24.99])
        assert.throws(() => idleCounters(sleeping, idleWindow([...startup, wake], 30), pair), /presents 0 -> 1/);
    assert.throws(() => idleWindow(startup, 24.99), /incomplete idle/);
    assert.throws(() => idleWindow(startup, NaN), /incomplete idle/);
    assert.throws(() => idleWindow([]), /coverage/);
    assert.throws(() => idleWindow([21]), /coverage/);
    assert.throws(() => idleWindow([1, NaN]), /coverage/);
});
test("continuous idle redraw compares wake state, never rewards slower wall-clock throughput", () => {
    const pair = "native-idle:app/chat-scroll";
    const stream = (hz) => Array.from({ length: 30 * hz }, (_, i) => i / hz);
    const a = idleWindow(stream(34), 30), b = idleWindow(stream(31), 30), sleeping = idleWindow([1], 30);
    assert.equal(a.idle_state, "continuous_active");
    assert.equal(a.totals.presents, 340);
    assert.equal(b.presents_per_second, 31);
    assert.throws(() => idleWindow(stream(1).slice(0, 29), 28.86), /incomplete idle/);
    idleCounters(a, b, pair);
    idleCounters(b, a, pair);
    assert.throws(() => idleCounters(sleeping, a, pair), /idle state/);
    assert.throws(() => idleCounters(a, sleeping, pair), /idle state/);
    assert.throws(() => idleWindow(stream(1).slice(0, 22), 30), /after startup cap/);
    const card = {
        claim: "counter",
        primary: { lane: "native-idle", workload: "app/chat-scroll", metric: "presents", now: 310, predicted: 0 },
        allowed_changes: {},
    };
    assert.throws(() => idleCounters(a, b, pair, card), /did not stop/);
    idleCounters(a, sleeping, pair, card);
});
test("closed inventory and append-only audit", () => {
    const old = validate(data),
        next = structuredClone(data);
    next.workloads[key].max.passes++;
    caught("raise ceiling without record", () => audit(old, next, "", ""), /unrecorded/);
    const from = data.workloads[key].max.passes;
    const record =
        JSON.stringify({
            kind: "change",
            key: "workloads." + key + ".max.passes",
            date: "2027-01-01",
            from,
            to: from + 1,
            reason: "test",
        }) + "\n";
    audit(old, next, "", record);
    caught("rewrite history", () => audit(old, old, record, ""), /rewritten/);
    const smaller = structuredClone(workloads[0]);
    smaller.viewport[0]--;
    next.workloads[key].digest = digest(smaller);
    caught("shrink viewport", () => audit(old, next, "", ""), /digest/);
    assert.throws(() => validateWorkload({ ...smaller, extra: true }));
    for (const edit of [
        (m) => delete m.max.wakes,
        (m) => (m.max.late = 1),
        (m) => (m.max.draws = -1),
        (m) => (m.digest = "placeholder"),
    ]) {
        const bad = structuredClone(data);
        edit(bad.workloads[key]);
        assert.throws(() => validate(bad));
    }
    const incomplete = structuredClone(data.workloads);
    delete incomplete[key];
    assert.throws(() => compare(data, incomplete));
    assert.throws(() => compare(data, { ...data.workloads, extra: {} }));
});
test("the skill's recipes, lanes, metrics, verdicts and example card are supported", () => {
    const skill = readFileSync(".agents/skills/mosaic-perf-cycle/SKILL.md", "utf8");
    const recipes = readFileSync("justfile", "utf8");
    for (const [, r] of skill.matchAll(/just (perf-[a-z]+)/g)) assert(recipes.includes("\n" + r + " "));
    for (const lane of lanes) assert(skill.includes("`" + lane + "`"));
    for (const m of ["passes", "presents", "logical_attachment_bytes"]) assert(names.includes(m) && skill.includes(m));
    for (const verdict of ["improved", "not-shown", "clear", "harm", "unresolved", "unavailable", "review", "fail"])
        assert(skill.includes("`" + verdict + "`"));
    const card = JSON.parse(readFileSync("scripts/perf/README.md", "utf8").split("```json\n")[1].split("```")[0]);
    validateCard(card);
    for (const bad of [
        { lanes: ["core"] },
        { visual: "lsb" },
        { guards: [] },
        { extra: 1 },
        { allowed_changes: { bad: 1 } },
    ])
        assert.throws(() => validateCard({ ...card, ...bad }));
});
