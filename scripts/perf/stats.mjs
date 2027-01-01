import assert from "node:assert/strict";

export function order(n, seed) {
    assert(Number.isInteger(n) && n >= 8 && n <= 40 && n % 4 === 0, "bad pair count");
    assert(Number.isInteger(seed) && seed > 0 && seed <= 0xffffffff, "bad seed");
    const result = [];
    while (result.length < n) {
        const block = ["AB", "AB", "BA", "BA"];
        for (let i = 3; i > 0; i--) {
            seed ^= seed << 13;
            seed ^= seed >>> 17;
            seed ^= seed << 5;
            const j = (seed >>> 0) % (i + 1);
            [block[i], block[j]] = [block[j], block[i]];
        }
        result.push(...block);
    }
    return result;
}
// With x=sqrt(df)*tan(theta) the t density is proportional to
// cos(theta)^(df-1). Integrate by reduction and invert by bisection.
function cdf(x, df) {
    function integral(t) {
        const c = Math.cos(t),
            s = Math.sin(t);
        let y = df % 2 ? t : s;
        for (let k = df % 2 ? 2 : 3; k < df; k += 2) y = (s * c ** (k - 1) + (k - 1) * y) / k;
        return y;
    }
    return 0.5 + (0.5 * integral(Math.atan(x / Math.sqrt(df)))) / integral(Math.PI / 2);
}
export function quantile(p, n) {
    let lo = 0,
        hi = 100;
    for (let i = 0; i < 50; i++) {
        const x = (lo + hi) / 2;
        if (cdf(x, n - 1) < p) lo = x;
        else hi = x;
    }
    return hi;
}
export function pairs(sd, delta, alpha) {
    for (let n = 8; n <= 40; n += 4)
        if (((quantile(1 - alpha, n) + quantile(0.9, n)) * sd) / Math.sqrt(n) <= delta) return n;
    return null;
}
export function budget(sd) {
    for (const limit of [1.03, 1.05, 1.1]) {
        const n = pairs(sd, Math.log(limit), 0.05);
        if (n) return { limit, n };
    }
    return { limit: null, n: null, verdict: "unavailable" };
}
export function sample(rows) {
    assert(rows.length >= 8, "missing pairs");
    const xs = Array.from(rows, ({ a, b }) => {
        assert(
            [a, b].every((v) => Number.isFinite(v) && v > 0),
            "invalid sample",
        );
        return Math.log(b / a);
    });
    const n = xs.length,
        mean = xs.reduce((a, b) => a + b) / n,
        sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
    const interval = (p) => {
        const half = (quantile(p, n) * sd) / Math.sqrt(n);
        return [Math.exp(mean - half), Math.exp(mean + half)];
    };
    return {
        n,
        sd,
        ratio: Math.exp(mean),
        one: interval(0.95),
        two: interval(0.975),
        p: sd === 0 ? +(mean === 0) : 2 * (1 - cdf((Math.abs(mean) * Math.sqrt(n)) / sd, n - 1)),
    };
}
export function calibrate(rows, count) {
    const stats = sample(rows);
    assert.equal(stats.n, 8);
    assert(stats.p >= 0.01 / count, "biased A/A pilot");
    const s_up = 1.353 * stats.sd;
    return { ...stats, s_up, ...budget(s_up) };
}
export function guard([l, u], limit) {
    return u <= limit ? "clear" : l > 1 ? "harm" : "unresolved";
}
export const primary = ([l, u]) => (u < 1 ? "improved" : "not-shown");
export function decide(rows, plan) {
    const stats = sample(rows);
    return { ...stats, verdict: plan.primary ? primary(stats.two) : guard(stats.one, plan.limit) };
}
export function filter(rows, n) {
    const flagged = rows.slice(0, n).filter((r) => r.flagged).length;
    assert(flagged <= n / 4, "more than 25% foreign load");
    const clean = rows.filter((r) => !r.flagged);
    assert(rows.length === n + flagged && clean.length === n, "flagged replacement or missing pair");
    return clean;
}
