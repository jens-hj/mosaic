// What the specs share: pages that fail on any error, and pixels of what the browser shows.
import { inflateSync } from "node:zlib";
import { test as base, expect } from "@playwright/test";

export { expect };

/** Counts frames, and reports errors of the GPU that the browser may keep to itself. */
function watch() {
    const waiting = new Set(), timers = new Set(), { requestAnimationFrame, cancelAnimationFrame, setTimeout, clearTimeout } = window;
    window.frames_ = { asked: 0, waiting, timers, pause: ms => new Promise(resolve => setTimeout(resolve, ms)) };
    window.setTimeout = (fn, ...rest) => {
        const id = setTimeout(() => {
            timers.delete(id);
            fn();
        }, ...rest);
        timers.add(id);
        return id;
    };
    window.clearTimeout = id => {
        timers.delete(id);
        clearTimeout(id);
    };
    window.requestAnimationFrame = fn => {
        window.frames_.asked++;
        const id = requestAnimationFrame.call(window, now => {
            waiting.delete(id);
            fn(now);
        });
        waiting.add(id);
        return id;
    };
    window.cancelAnimationFrame = id => {
        waiting.delete(id);
        cancelAnimationFrame.call(window, id);
    };
    const adapter = window.GPUAdapter?.prototype, { requestDevice } = adapter ?? {};
    if (adapter) adapter.requestDevice = async function (...args) {
        const device = await requestDevice.apply(this, args);
        device.addEventListener("uncapturederror", ev => console.error(`WebGPU: ${ev.error.message}`));
        return device;
    };
}

/** Firefox advises against textures that are filled in parts. Nothing is wrong with them. */
const ADVICE = /WebGL warning: \w+: (Texture has not been initialized prior to a partial upload|Tex image TEXTURE_2D level 0 is incurring lazy initialization)/;
/** It also reports the context that the host gives back after it found out whether there is WebGL2. */
const PROBE = /"WebGL context was lost\." \{file: "[^"]*\/mosaic_webgl\.js"/;

export const test = base.extend({
    page: async ({ page }, use) => {
        const problems = [];
        let probes = 0;
        page.on("console", m => {
            if (!["warning", "error"].includes(m.type()) || ADVICE.test(m.text()) || (PROBE.test(m.text()) && !probes++)) return;
            problems.push(`${m.type()}: ${m.text()}`);
        });
        page.on("pageerror", error => problems.push(`uncaught: ${error.message}`));
        page.on("requestfailed", request => problems.push(`failed: ${request.url()}`));
        page.on("response", r => { if (r.status() >= 400) problems.push(`${r.status()}: ${r.url()}`); });
        await page.addInitScript(watch);
        await use(page);
        // A canvas hands out the context that it has, and WebGL keeps its first error until asked.
        const gl = await page.evaluate(() => {
            const canvas = document.querySelector("canvas");
            if (canvas?.dataset.renderer !== "webgl2") return null;
            const gl = canvas.getContext("webgl2");
            return { lost: gl.isContextLost(), error: gl.getError() };
        });
        if (gl) expect(gl).toEqual({ lost: false, error: 0 });
        expect(problems).toEqual([]);
    },
});

/** Opens `view` (counter, form or landing) on the backend of the project, and makes sure that it is the one. */
export async function open(page, view, route = "") {
    const { backend } = test.info().project.metadata;
    const at = view === "landing" ? `/?backend=${backend}` : `/view.html?view=${view}&backend=${backend}`;
    await page.goto(at + route);
    await expect(page.locator("canvas")).toHaveAttribute("data-renderer", backend);
    await expect(page.getByRole(view === "form" ? "textbox" : "button").first()).toBeAttached();
    await rest(page);
    return page.locator("canvas");
}

/**
 * Waits until the view draws no more frames. A slow machine can take a while for one that it was
 * asked for, and a pause within an animation is no rest. Only the caret of a text field blinks on.
 */
export function rest(page) {
    return page.evaluate(async () => {
        const { waiting, timers, pause } = window.frames_;
        const busy = () => waiting.size || (timers.size && !document.activeElement?.matches("textarea, input[type=text]"));
        for (let quiet = 0, asked = -1; quiet < 4; await pause(50)) {
            quiet = busy() || window.frames_.asked !== asked ? 0 : quiet + 1;
            asked = window.frames_.asked;
        }
    });
}

/** Frames and changes of the page within `ms`. */
export function activity(page, ms) {
    return page.evaluate(async ms => {
        let changes = 0;
        const observer = new MutationObserver(list => { changes += list.length; }), before = window.frames_.asked;
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        await window.frames_.pause(ms);
        observer.disconnect();
        return { frames: window.frames_.asked - before, changes };
    }, ms);
}

/** Decodes the 8-bit RGB and RGBA files that browsers write. */
function decodePng(file) {
    const width = file.readUInt32BE(16), height = file.readUInt32BE(20), n = { 2: 3, 6: 4 }[file[25]];
    if (file[24] !== 8 || !n || file[28]) throw new Error("Unexpected kind of PNG");
    const parts = [];
    for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at))
        if (file.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
    const raw = inflateSync(Buffer.concat(parts)), stride = width * n, out = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)], from = y * (stride + 1) + 1, to = y * stride;
        for (let i = 0; i < stride; i++) {
            const a = i < n ? 0 : out[to + i - n], b = y ? out[to + i - stride] : 0, c = y && i >= n ? out[to + i - stride - n] : 0;
            const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            const guess = [0, a, b, a + b >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
            out[to + i] = raw[from + i] + guess;
        }
    }
    return { width, height, n, data: out };
}

/** What the browser shows, in device pixels. Boxes and points are in CSS pixels. */
export class Picture {
    static async take(page) {
        await rest(page);
        const picture = Object.assign(new Picture(), decodePng(await page.screenshot()));
        const size = page.viewportSize(), dpr = await page.evaluate(() => devicePixelRatio);
        expect([picture.width, picture.height]).toEqual([size.width * dpr, size.height * dpr]);
        return Object.assign(picture, { dpr });
    }
    pixel(x, y) {
        const at = (y * this.width + x) * this.n;
        return [...this.data.subarray(at, at + 3)];
    }
    at(x, y) { return this.pixel(Math.floor(x * this.dpr), Math.floor(y * this.dpr)); }
    *inside({ x, y, width, height }) {
        const end = [Math.min(this.width, Math.floor((x + width) * this.dpr)), Math.min(this.height, Math.floor((y + height) * this.dpr))];
        for (let py = Math.max(0, Math.ceil(y * this.dpr)); py < end[1]; py++)
            for (let px = Math.max(0, Math.ceil(x * this.dpr)); px < end[0]; px++) yield [px, py, this.pixel(px, py)];
    }
    /** Smallest box around the pixels of `box` that `test` takes, and how many there are. */
    find(box, test) {
        let count = 0, left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (const [x, y, color] of this.inside(box)) if (test(color, x, y)) {
            count++;
            left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
        }
        const { dpr } = this;
        return { count, box: count ? { x: left / dpr, y: top / dpr, width: (right - left) / dpr, height: (bottom - top) / dpr } : null };
    }
    /** What differs from `other` by more than `slack`, which dithering does not. */
    changes(other, box = { x: 0, y: 0, width: Infinity, height: Infinity }, slack = 3) {
        return this.find(box, (color, x, y) => distance(color, other.pixel(x, y)) > slack);
    }
}

export const distance = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

export function expectColor(actual, expected, slack = 3) {
    expect(distance(actual, expected), `${actual} is not ${expected}`).toBeLessThanOrEqual(slack);
}

export function expectInside(box, outer, slack = 2) {
    const fits = box && box.x >= outer.x - slack && box.y >= outer.y - slack && box.x + box.width <= outer.x + outer.width + slack &&
        box.y + box.height <= outer.y + outer.height + slack;
    expect(fits, `${JSON.stringify(box)} reaches out of ${JSON.stringify(outer)}`).toBeTruthy();
}

/** Text in `ink` has full strokes, and edges that are between `ink` and what is behind it. */
export function expectSmoothText(picture, box, ink) {
    const [, , ground] = picture.inside(box).next().value;
    const span = ink.map((v, i) => v - ground[i]), length = span.reduce((sum, v) => sum + v * v, 0);
    let full = 0, edges = 0;
    for (const [, , color] of picture.inside(box)) {
        const t = color.reduce((sum, v, i) => sum + (v - ground[i]) * span[i], 0) / length;
        if (t > 0.9) full++;
        else if (t > 0.15) edges++;
        expectColor(color, ground.map((v, i) => v + span[i] * Math.min(1, Math.max(0, t))), 12);
    }
    expect(full, "full strokes").toBeGreaterThan(20);
    expect(edges, "smooth edges").toBeGreaterThan(20);
}
