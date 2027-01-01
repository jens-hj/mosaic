import test from "node:test";
import assert from "node:assert/strict";
import { budget, calibrate, decide, filter, guard, order, pairs, primary, quantile, sample } from "./stats.mjs";
import { paired } from "./compare.mjs";

test("Student limits and all design pilot sizes", () => {
    assert(Math.abs(quantile(0.975, 8) - 2.36462425) < 1e-7);
    for (const [sd, ...want] of [
        [0.03, 12, 8, 8, 8, 8],
        [0.06, 40, 16, 8, 20, 8],
        [0.08, null, 28, 8, 28, 12],
        [0.1, null, 40, 12, null, 12],
        [0.15, null, null, 24, null, 24],
        [0.19, null, null, 36, null, 40],
        [0.25, null, null, null, null, null],
    ])
        assert.deepEqual(
            [
                ...[1.03, 1.05, 1.1].map((v) => pairs(sd, Math.log(v), 0.05)),
                ...[0.95, 0.9].map((v) => pairs(sd, -Math.log(v), 0.025)),
            ],
            want,
        );
    assert.equal(budget(0.25).verdict, "unavailable");
});
test("guard and primary boundaries, invalid samples and A/A bias", () => {
    assert.equal(guard([1.01, 1.03], 1.03), "clear");
    assert.equal(guard([1, 1.031], 1.03), "unresolved");
    assert.equal(guard([1.001, 1.031], 1.03), "harm");
    assert.equal(primary([0.9, 1]), "not-shown");
    assert.equal(primary([0.9, 0.999]), "improved");
    const rows = Array(8).fill({ a: 5, b: 5 });
    assert.equal(calibrate(rows, 6).n, 8);
    assert.equal(decide(rows, { limit: 1.03 }).verdict, "clear");
    for (const b of [0, null, undefined, NaN, Infinity, -1]) assert.throws(() => sample([...rows, { a: 1, b }]));
    assert.throws(() => calibrate(Array(8).fill({ a: 1, b: 2 }), 6), /biased/);
});
test("reproducible balanced blocks and one replacement per foreign pair", async () => {
    for (const n of [0, -1, NaN, 1.5, 2 ** 32]) assert.throws(() => order(8, n));
    const seq = order(40, 123);
    assert.deepEqual(seq, order(40, 123));
    for (let i = 0; i < 40; i += 4) assert.equal(seq.slice(i, i + 4).filter((x) => x === "AB").length, 2);
    const rows = [];
    let i = 0;
    const clean = await paired(
        8,
        5,
        { snapshot: () => ({ claimed: false }), load: () => (++i < 3 ? 0.2 : 0) },
        (side) => side,
        rows,
    );
    assert.equal(clean.length, 8);
    assert.equal(rows.length, 10);
    assert.deepEqual(
        rows.slice(-2).map((r) => r.sequence),
        rows.slice(0, 2).map((r) => r.sequence),
    );
    assert.throws(() => filter(rows.slice(0, 8), 8), /missing/);
    rows[2].flagged = true;
    assert.throws(() => filter(rows, 8), /25%/);
});
