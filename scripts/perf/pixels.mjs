import { readFileSync, writeFileSync } from "node:fs";
import { fail } from "./build.mjs";

export function diff(a, b, channels = 4) {
    if (!a.length || a.length !== b.length || a.length % channels) throw Error("image dimensions");
    const signs = Array.from({ length: channels }, () => [0, 0]);
    let changed = 0,
        max = 0;
    for (let i = 0; i < a.length; i += channels) {
        let any = false;
        for (let j = 0; j < channels; j++) {
            const delta = b[i + j] - a[i + j];
            if (!delta) continue;
            max = Math.max(max, Math.abs(delta));
            signs[j][+(delta > 0)]++;
            any = true;
        }
        changed += any;
    }
    const area = (changed * channels) / a.length;
    const tint = area > 0.01 && signs.some(([n, p]) => n + p > 0 && Math.max(n, p) >= 3 * Math.min(n, p));
    const alpha = channels === 4 && signs[3].some(Boolean);
    return {
        area,
        max,
        signs,
        strict: max ? "fail" : "pass",
        lsb: max > 1 || alpha || tint ? "fail" : max ? "review" : "pass",
    };
}
export function pixels(a, b, mode, dir, out) {
    if (!a.length || a.length !== b.length) throw fail("tick coverage");
    const seen = new Set();
    for (let i = 0; i < a.length; i++) {
        const x = a[i],
            y = b[i];
        if (!x || !y || x.width !== y.width || x.height !== y.height || x.channels !== y.channels)
            throw fail("missing or resized tick " + i);
        if (x.id === y.id || seen.has(x.id + y.id)) continue;
        seen.add(x.id + y.id);
        const left = readFileSync(dir + "/" + x.id),
            right = readFileSync(dir + "/" + y.id);
        const d = diff(left, right, x.channels);
        const file = dir + "/" + x.id + "-" + y.id + ".ppm",
            rgb = Buffer.alloc(x.width * x.height * 3);
        for (let k = 0; k < rgb.length; k++) {
            const j = Math.floor(k / 3) * (x.channels ?? 4) + (k % 3);
            rgb[k] = Math.max(0, Math.min(255, 128 + 100 * (right[j] - left[j])));
        }
        writeFileSync(file, Buffer.concat([Buffer.from("P6\n" + x.width + " " + x.height + "\n255\n"), rgb]));
        out.push({ tick: i, ...d, file, base: x.id, head: y.id });
        if (d[mode === "strict" ? "strict" : "lsb"] === "fail")
            throw fail("pixel regression at tick " + i + " max=" + d.max + " " + file);
    }
}
export function idleCounters(base, head, pair, card) {
    const p = card?.primary;
    const primary = card?.claim === "counter" && pair === p.lane + ":" + p.workload && p.metric === "presents";
    const allowed = card?.allowed_changes[pair + ":presents"];
    if (base.idle_state === "continuous_active") {
        // Wall-clock throughput cannot prove a reduction. A card can target stopping entirely.
        if (primary || allowed !== undefined) {
            if ((primary ? p.predicted : allowed) === 0 && head.idle_state === "settled" && head.totals.presents === 0)
                return;
            throw fail(pair + " continuous redraw did not stop");
        }
        if (head.idle_state === "continuous_active") return;
    }
    if (base.idle_state !== head.idle_state)
        throw fail(pair + " idle state " + base.idle_state + " -> " + head.idle_state);
    counters(base.totals, head.totals, pair, card);
}
export function counters(base, head, pair, card, noise = {}) {
    const p = card?.primary;
    if (Object.keys(base).sort().join() !== Object.keys(head).sort().join()) throw fail("counter coverage " + pair);
    for (const [k, n] of Object.entries(base)) {
        const v = head[k],
            key = pair + ":" + k,
            allowed = card?.allowed_changes[key];
        if (!Number.isSafeInteger(v) || v < 0) throw Error("invalid " + key);
        if (card?.claim === "counter" && key === p.lane + ":" + p.workload + ":" + p.metric) {
            if (Math.abs(n - p.now) > (noise[k] ?? 0)) throw Error("primary baseline mismatch " + key);
            if (n - v <= (noise[k] ?? 0) || n - v < (p.now - p.predicted) / 2) throw fail("primary missed " + key);
        } else if (k === "presents" ? v !== (allowed ?? n) : v > (allowed ?? n + (noise[k] ?? 0)))
            throw fail(key + " " + n + " -> " + v);
    }
}
