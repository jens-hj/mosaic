import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { audit, compare, validate } from "./ratchet.mjs";
import { counters, diff, pixels } from "./pixels.mjs";
import { image } from "./lanes.mjs";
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
