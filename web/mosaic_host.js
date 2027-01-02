// Mounts the module on a canvas: input, focus, clipboard, history and frames. Drawing is in
// mosaic_renderer.js, and the layout of the exchanged memory in mosaic_stream.js.
import { ABI_VERSION, META_WORDS, TEXT_MASK, OPEN_URL, COPY_TEXT, decodeCommands, decodeMeta, decodeSemantics, elementParts } from "./mosaic_stream.js";
import { AriaTree } from "./mosaic_aria.js";
import { createRenderer } from "./mosaic_renderer.js";
import { fontGate, measureRuns, rasterTextMask } from "./mosaic_text.js";

export { decodeCommands };

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

/** Rounds of measuring text before a frame shows with estimates and the next one goes on. */
const MEASURE_ROUNDS = 3;

const keys = new Map(Object.entries({
    Tab: 9, Enter: 13, Backspace: 8, Delete: 127, Escape: 27, ArrowLeft: 1073741904,
    ArrowRight: 1073741903, ArrowUp: 1073741906, ArrowDown: 1073741905,
    Home: 1073741898, End: 1073741901, PageUp: 1073741899, PageDown: 1073741902,
}));
const keycode = event => keys.get(event.key) ?? (event.key.length === 1 ? event.key.toLowerCase().codePointAt(0) : 0);

/** Keys that the browser turns into `copy`, `cut` and `paste` events, unless they are prevented. */
const isClipboardKey = ev => (ev.ctrlKey || ev.metaKey) && !ev.altKey && /^[cxv]$/i.test(ev.key);

/** Calls the exports of a module for one view, and moves values through its memory. */
export class MosaicModule {
    #buffers = new Map();
    #meta;
    #frame;
    /** Revision of the semantics that the page shows. Until it is right, the module sends them again. */
    semantics = 0;

    constructor(exports) {
        exports.__wasm_call_ctors?.();
        const version = exports.mosaic_web_version?.();
        if (version !== ABI_VERSION)
            throw new Error(`mosaic_web.wasm has version ${version ?? "unknown"}, but this page needs ${ABI_VERSION}. Rebuild both.`);
        this.exports = exports;
        this.handle = 0n;
    }
    #invoke(name, ...args) {
        if (!this.exports) throw new Error("Mosaic WASM instance retired after a trap");
        try {
            return this.exports[name](...args);
        } catch (error) {
            // Blood retires a trapped instance. Even destroy and blood_free would trap again.
            if (error instanceof WebAssembly.RuntimeError) {
                this.exports = null;
                this.#buffers.clear();
            }
            throw error;
        }
    }
    open(width, height, proof = false) {
        const create = proof === "fragment" ? "mosaic_web_create_fragment_proof" :
            proof === "material" ? "mosaic_web_create_material_proof" :
            proof ? "mosaic_web_create_proof" : "mosaic_web_create";
        this.handle = this.#invoke(create, width, height);
        if (this.exports.mosaic_web_enable_fragment_fills_v1) this.call("enable_fragment_fills_v1");
    }
    close() {
        if (!this.exports) return;
        this.call("destroy");
        for (const { ptr, size } of this.#buffers.values()) this.#invoke("blood_free", ptr, size);
        this.#buffers.clear();
    }
    /** Memory of at least `size` bytes that the next call with `name` reuses. */
    #reserve(name, size) {
        const old = this.#buffers.get(name);
        if (old && old.size >= size) return old.ptr;
        const capacity = Math.max(64, size, (old?.size ?? 0) * 2);
        const ptr = this.#invoke("blood_alloc", capacity, 16) >>> 0;
        if (!ptr) throw new Error("Mosaic WASM allocation failed");
        if (old) this.#invoke("blood_free", old.ptr, old.size);
        this.#buffers.set(name, { ptr, size: capacity });
        return ptr;
    }
    call(name, ...args) { return this.#invoke(`mosaic_web_${name}`, this.handle, ...args); }
    send(name, text, ...args) {
        const bytes = encoder.encode(text), ptr = this.#reserve("input", bytes.length);
        new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
        return this.call(name, ptr, bytes.length, ...args);
    }
    /** Text of an export that returns the length it needs. */
    receive(name) {
        let size = 0;
        for (;;) {
            const ptr = this.#reserve("text", size), n = this.call(name, ptr, size);
            if (n <= size) return decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, n));
            size = n;
        }
    }
    tick(seconds) {
        const ptr = this.#reserve("meta", META_WORDS * 4);
        if (!this.call("tick_and_encode", seconds, this.semantics, ptr, META_WORDS)) throw new Error("Failed to encode Mosaic frame");
        const memory = this.exports.memory.buffer;
        if (this.#meta?.buffer !== memory || this.#meta.byteOffset !== ptr)
            this.#meta = new Float32Array(memory, ptr, META_WORDS);
        return decodeMeta(this.#meta);
    }
    /** Call outside a borrowed frame. Allocation and atlas construction can grow WASM memory. */
    contourAtlas({ id, revision, viewBox }, scale, padding) {
        scale = Math.fround(scale);
        if (!(scale > 0) || !Number.isInteger(padding) || padding < 0 || padding > 2048) return null;
        const gutter = padding + 1;
        const width = Math.ceil(Math.fround(viewBox[2] * scale)) + 2 * gutter;
        const height = Math.ceil(Math.fround(viewBox[3] * scale)) + 2 * gutter;
        if (!(width * width + height * height < 4095 * 4095)) return null;
        const bytes = 4 * width * height, ptr = this.#reserve("contour", bytes);
        if (!this.call("contour_atlas", id, revision, scale, padding, ptr, bytes)) return null;
        return { width, height, scale, origin: [viewBox[0] - gutter / scale, viewBox[1] - gutter / scale],
            rgba: new Uint8Array(this.exports.memory.buffer, ptr, bytes).slice() };
    }
    /** Views of the current frame, valid until the next call. The semantics follow the words that draw it. */
    frame({ words, pool, pixels, sceneWords = words }) {
        const w = this.#reserve("words", words * 4), t = this.#reserve("pool", pool), p = this.#reserve("pixels", pixels);
        if (!this.call("copy_frame", w, words, t, pool, p, pixels)) throw new Error("Invalid Mosaic frame lengths");
        const memory = this.exports.memory.buffer, previous = this.#frame;
        // Growth detaches every old view. Reuse only an exact match, including the lengths.
        if (previous?.words.buffer === memory && previous.words.byteOffset === w && previous.words.length === sceneWords &&
            previous.semantics.length === words - sceneWords &&
            previous.pool.byteOffset === t && previous.pool.length === pool &&
            previous.pixels.byteOffset === p && previous.pixels.length === pixels) return previous;
        return this.#frame = { words: new Float32Array(memory, w, sceneWords),
            semantics: new Float32Array(memory, w + sceneWords * 4, words - sceneWords), pool: new Uint8Array(memory, t, pool),
            pixels: new Uint8Array(memory, p, pixels) };
    }
    requests(name) {
        const ptr = this.#reserve("meta", 16);
        if (!this.call(name, ptr, 4)) throw new Error(`Failed to read Mosaic ${name}`);
        const [a, b, c, d] = new Float32Array(this.exports.memory.buffer, ptr, 4);
        const { words, pool } = this.frame({ words: a + b * 65536, pool: c + d * 65536, pixels: 0 });
        return Array.from(decodeCommands(words, pool));
    }
    /**
     * Answers all requests. They are decoded before the first call back into the module, which can
     * grow its memory. A mask that `raster` returns null for is asked for again in the next round.
     */
    measure(measure, raster = rasterTextMask) {
        const runs = [];
        for (const request of this.requests("measure_requests")) {
            if (request.op !== TEXT_MASK) { runs.push(request); continue; }
            const mask = raster(request);
            if (!mask) continue;
            const { alpha, ink } = mask;
            const ptr = this.#reserve("alpha", alpha.length);
            new Uint8Array(this.exports.memory.buffer, ptr, alpha.length).set(alpha);
            if (!this.call("supply_text_mask", request.key, request.width, request.height, ...ink, ptr, alpha.length))
                throw new Error("Mosaic text mask does not match the request");
        }
        const values = measure(runs);
        const at = this.#reserve("values", values.byteLength);
        new Float32Array(this.exports.memory.buffer, at, values.length).set(values);
        if (!this.call("supply_measures", at, values.length)) throw new Error("Mosaic text measurements do not match the request");
    }
}

/** Goes to `url` in a new tab that knows neither this page nor its address. False if it was blocked. */
function openTab(url, page) {
    // With "noopener" in its features `open` returns null, and nobody could tell whether it worked.
    const tab = page.open("about:blank", "_blank");
    if (!tab) return false;
    tab.opener = null;
    const link = tab.document?.createElement("a");
    if (!link) {
        tab.location.replace(url);
        return true;
    }
    link.href = url;
    link.rel = "noopener noreferrer";
    tab.document.body.append(link);
    link.click();
    return true;
}

/**
 * Starts what the module asked for since the last gesture, before the handler of `event` returns:
 * browsers only open tabs and write the clipboard for a user who just did something. `done` gets
 * the id of each effect and whether it worked. The module forgets an effect once it is taken, so
 * they stay with it while the browser does not count `event` as such a gesture.
 */
export function drainEffects(event, app, done, page = window) {
    if (!event.isTrusted || page.navigator?.userActivation?.isActive === false) return;
    for (const effect of app.requests("take_effects")) {
        const finish = ok => done(effect.id, ok);
        try {
            if (effect.op === COPY_TEXT) {
                page.navigator.clipboard.writeText(effect.text).then(() => finish(true), () => finish(false));
                continue;
            }
            if (effect.op !== OPEN_URL) throw new Error("Invalid Mosaic effect");
            const url = new URL(effect.url, page.location.href), mail = url.protocol === "mailto:";
            if (!mail && !["http:", "https:"].includes(url.protocol)) { finish(false); continue; }
            // A mail program opens beside the page, and would leave a new tab empty.
            if (effect.newTab && !mail) {
                finish(openTab(url.href, page));
                continue;
            }
            page.location.assign(url.href);
        } catch { finish(false); continue; }
        finish(true);
    }
}

/** Keeps the browser on the history entry that the router of the module is on. */
export class RouteHistory {
    #sync;
    /** Routes of the entries that this page knows to be next to each other, by router index. */
    #trail = new Map();
    #index = 0;
    #followed = false;
    #target = null;

    /** `sync(path, index)` tells the module where the browser went. `index` is -1 for a new entry. */
    constructor(sync) { this.#sync = sync; }

    /** The browser moved to another entry, or the page just opened. */
    follow() {
        let path = location.hash;
        try { path = decodeURI(path); } catch { /* A stray % stands for itself. */ }
        this.#target = null;
        this.#followed = true;
        this.#sync(path, history.state?.mosaic ?? -1);
    }
    /** The module is at `route`, its entry `index`. */
    settle(route, index) {
        const known = this.#trail.get(index) === route;
        if (this.#followed) {
            this.#followed = false;
            if (!known) {
                if (index === this.#index + 1) this.#forgetForward();
                else this.#trail.clear();
            }
            if (history.state?.mosaic !== index) history.replaceState({ ...history.state, mosaic: index }, "");
        } else if (this.#target !== null || (known && index === this.#index)) {
            return;
        } else if (known) {
            const order = [...this.#trail.keys()].sort((a, b) => a - b);
            this.#target = index;
            history.go(order.indexOf(index) - order.indexOf(this.#index));
            return;
        } else {
            const url = `#${encodeURI(route)}`, state = { mosaic: index };
            if (index > this.#index) {
                this.#forgetForward();
                history.pushState(state, "", url);
            } else {
                // The browser has no such entry, and going back might leave the page.
                if (index < this.#index) this.#trail.clear();
                history.replaceState(state, "", url);
            }
        }
        this.#trail.set(index, route);
        this.#index = index;
    }
    #forgetForward() {
        for (const i of [...this.#trail.keys()]) if (i > this.#index) this.#trail.delete(i);
    }
}

// A retained GPU canvas can keep its last presentation. Compare the exact command bits and
// string bytes, excluding cursor and history metadata. Only the owned copies survive memory growth.
class PresentedFrame {
    bits = new Uint32Array(0);
    bytes = new Uint8Array(0);
    length = -1;
    strings = 0;

    invalidate() { this.length = -1; }

    unchanged({ words, pool, pixels }, strings) {
        // Uploads can dwarf the scene. Don't keep a second copy of them.
        if (pixels.length || words.length > 65536 || strings > 65536) {
            this.invalidate();
            return false;
        }
        if (this.words !== words) {
            this.words = words;
            this.view = new Uint32Array(words.buffer, words.byteOffset, words.length);
        }
        const bits = this.view;
        if (this.length === bits.length && this.strings === strings) {
            let i = 0;
            while (i < bits.length && bits[i] === this.bits[i]) i++;
            if (i === bits.length) {
                i = 0;
                while (i < strings && pool[i] === this.bytes[i]) i++;
                if (i === strings) return true;
            }
        }
        if (bits.length > this.bits.length) this.bits = new Uint32Array(bits.length * 2);
        if (pool.length > this.bytes.length) this.bytes = new Uint8Array(pool.length * 2);
        this.length = bits.length;
        this.strings = strings;
        this.bits.set(bits);
        this.bytes.set(pool);
        return false;
    }
}

/**
 * Mounts the module at `wasmUrl` on `canvas`. `onDiagnostics` gets what is wrong with the last
 * source, one problem per line, and an empty string once nothing is. `onEvent` gets
 * `{ event, handler, value, args }` for every handler that a source names. `forceBackend` picks
 * what draws, see `createRenderer`. `fragments` lists trusted, build-time { id, name, wgsl, glsl }
 * functions. Only the numeric ID and per-instance values travel through WASM. `onReduced`
 * receives renderer fallback diagnostics, also available on the handle as `reduced`.
 */
export async function mountMosaicHost(canvas, wasmUrl = "../build/mosaic_web.wasm", {
    onDiagnostics = text => { if (text) console.warn(text); },
    onReduced = text => console.warn(text),
    onEvent = () => {}, proof = false, initGpu, forceBackend, fragments,
} = {}) {
    const response = await fetch(wasmUrl);
    if (!response.ok) throw new Error(`Mosaic WASM request failed (${response.status})`);
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    const app = new MosaicModule(instance.exports);
    const reduced = [], presented = new PresentedFrame();
    /** Takes the page over to another canvas, once there is something to take over. */
    let moved = () => {};
    const say = () => { if (canvas.dataset) canvas.dataset.renderer = renderer.kind; };
    const renderer = await createRenderer(canvas, {
        initGpu, forceBackend, fragments,
        onRestore() {
            // This resets both retained batch and contour revisions.
            presented.invalidate();
            app.call("reset_quad_batches");
            say();
            schedule();
        },
        onCanvas(fresh) {
            canvas = fresh;
            moved();
        },
        onReduced(text) {
            reduced.push(text);
            onReduced(text);
        },
    });
    app.open(canvas.clientWidth, canvas.clientHeight, proof);

    const controller = new AbortController(), { signal } = controller;
    const on = (target, type, fn, options) => target.addEventListener(type, fn, { ...options, signal });
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const theme = matchMedia("(prefers-color-scheme: dark)");
    const ruler = document.createElement("canvas").getContext("2d");
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const ime = document.createElement("textarea");
    ime.setAttribute("aria-label", "Mosaic text input");
    ime.autocomplete = "off";
    ime.spellcheck = false;
    ime.tabIndex = -1;
    ime.style.cssText = "position:fixed;opacity:0;pointer-events:none;resize:none;padding:0;border:0;width:2px;height:20px;top:0;left:0;font:16px monospace";
    // Screen readers cannot look into a canvas, so what it shows is also here. The canvas stays the
    // only tab stop. From there the focus follows the one of the view, and the module gets the keys.
    const aria = new AriaTree((id, action, value = "") => app.send("semantic_action", value, ...elementParts(id), action));
    canvas.after(ime, aria.root);
    const oldAttributes = ["tabindex", "role"].map(name => [name, canvas.getAttribute(name)]);
    canvas.tabIndex = 0;
    if (!canvas.getAttribute("role")) canvas.setAttribute("role", "application");

    let dpr = 1, raf = 0, timer = 0, last = performance.now(), route = "/", composing = false, mediaDpr;
    let cursor = "", described = "";
    const routes = new RouteHistory((path, index) => app.send("sync_route", path, index));
    let hidden = document.hidden, away = false;
    const schedule = () => { if (!raf && !hidden && !away && !signal.aborted) raf = requestAnimationFrame(draw); };
    function visibility() {
        hidden = document.hidden;
        if (hidden || away) {
            cancelAnimationFrame(raf);
            clearTimeout(timer);
            raf = timer = 0;
        } else {
            // Absolute deadlines still use the page clock, but don't integrate a background fling.
            last = performance.now();
            schedule();
        }
    }
    on(document, "visibilitychange", visibility);
    on(window, "pagehide", () => { away = true; visibility(); });
    on(window, "pageshow", () => { away = false; visibility(); });
    const fontReady = fontGate(document.fonts, schedule);
    const raster = request => fontReady(request) ? rasterTextMask(request) : null;

    const effects = event => drainEffects(event, app, (id, ok) => {
        if (signal.aborted) return;
        app.call("effect_result", id, +ok);
        schedule();
    });
    function updateMotion() {
        app.call("set_reduced_motion", +motion.matches);
        schedule();
    }
    on(motion, "change", updateMotion);

    const atlas = (upload, scale, padding) => app.contourAtlas(upload, scale, padding);
    const measure = runs => measureRuns(ruler, runs, segmenter);
    /** Keeps the focus of the page on what has it in the view, if the view has it at all. */
    function syncFocus(held, { wantsText }) {
        if (!held) return;
        const at = document.activeElement, own = aria.focused;
        const to = !wantsText ? own ?? canvas : at === own ? own : ime;
        if (to !== at) to.focus({ preventScroll: true });
        if (to !== ime || described === aria.focusedLabel) return;
        ime.setAttribute("aria-description", described = aria.focusedLabel);
    }
    function draw(now) {
        raf = 0;
        if (hidden || away || signal.aborted) return;
        clearTimeout(timer);
        flushInput();
        // Time asleep counts too: the caret has to blink on.
        app.call("set_time", now / 1000);
        let meta = app.tick(Math.max(0, now - last) / 1000);
        last = Math.max(last, now);
        for (let round = 0; meta.unmeasured && round < MEASURE_ROUNDS; round++) {
            app.measure(measure, raster);
            meta = app.tick(0);
        }
        let frame = app.frame(meta);
        // External drivers and the immediate 2D painter own their own presentation lifecycle.
        const drawFrame = initGpu || renderer.kind === "canvas2d" ||
            !presented.unchanged(frame, meta.sceneText) || renderer.unsettled;
        if (drawFrame) {
            // Working out the distances to a contour can move the memory with the frame.
            if (renderer.prepareContours(frame.words, frame.pool, dpr, atlas)) frame = app.frame(meta);
            const { words, pool, pixels } = frame;
            renderer.draw(words, pool, pixels, dpr);
        }
        const { pool } = frame;
        const pointer = decoder.decode(pool.subarray(meta.cursor, meta.route));
        if (pointer !== cursor) canvas.style.cursor = aria.root.style.cursor = cursor = pointer;
        route = decoder.decode(pool.subarray(meta.route));
        const change = meta.semantics ? decodeSemantics(frame.semantics, pool) : null;
        // Finish reading borrowed views before calling back into the module.
        if (drawFrame) app.call("commit_frame");
        // An element that the view takes away loses the focus first.
        const active = document.activeElement, held = active === canvas || active === ime || aria.owns(active);
        if (change) {
            aria.follow(canvas);
            aria.apply(change);
            app.semantics = meta.semantics;
        }
        if (!meta.redraw) aria.settle();
        routes.settle(route, meta.routeIndex);
        if (meta.wantsText) {
            const rect = canvas.getBoundingClientRect(), [x, y, w, h] = meta.caret;
            Object.assign(ime.style, {
                left: `${rect.left + x}px`, top: `${rect.top + y}px`,
                width: `${Math.max(w, 1)}px`, height: `${Math.max(h, 1)}px`,
            });
        }
        syncFocus(held, meta);
        // What moved is drawn once more where it came to rest.
        if (meta.redraw || meta.unmeasured || renderer.unsettled) schedule();
        else if (meta.wake >= 0) timer = setTimeout(schedule, meta.wake);
        if (meta.diagnosticsChanged) onDiagnostics(app.receive("diagnostics"));
        if (meta.calls) for (const call of app.receive("take_calls").split("\u001e").slice(0, -1)) {
            const [event, handler, value, ...args] = call.split("\u001f");
            onEvent({ event, handler, value, args });
        }
    }

    function resize() {
        const { width, height } = canvas.getBoundingClientRect();
        const scale = window.devicePixelRatio || 1;
        if (scale !== dpr) presented.invalidate();
        dpr = scale;
        const size = [width, height].map(v => Math.max(1, Math.round(v * dpr)));
        // Setting a size clears the canvas, also if it had that before.
        if (canvas.width !== size[0] || canvas.height !== size[1]) presented.invalidate();
        if (canvas.width !== size[0]) canvas.width = size[0];
        if (canvas.height !== size[1]) canvas.height = size[1];
        aria.cover(canvas);
        app.call("push_resize", width, height, dpr);
        mediaDpr?.removeEventListener("change", resize);
        mediaDpr = matchMedia(`(resolution: ${dpr}dppx)`);
        mediaDpr.addEventListener("change", resize, { once: true });
        schedule();
    }
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    on(window, "resize", resize);
    const setDarkMode = dark => {
        app.call("push_theme", dark ? 1 : 0);
        schedule();
    };
    on(theme, "change", () => setDarkMode(theme.matches));
    // Text measured before its font arrived has the widths of another font.
    if (document.fonts) on(document.fonts, "loadingdone", () => {
        app.call("reset_measures");
        presented.invalidate();
        renderer.fontsChanged();
        schedule();
    });
    const follow = () => {
        routes.follow();
        schedule();
    };
    on(window, "popstate", follow);
    on(window, "hashchange", follow);

    const DOWN = 0, MOVE = 1, UP = 2, CANCEL = 3;
    const held = new Map();
    // Only consecutive samples of the same stream may replace one another. Flush before
    // switching fingers, input kinds or ending a gesture, while user activation is still live.
    let pending = null, dx = 0, dy = 0;
    const mouse = { x: NaN, y: NaN };
    const wheel = {};
    const ownsWheel = app.exports.mosaic_web_owns_wheel?.();
    function flushInput() {
        const sample = pending;
        if (!sample) return;
        pending = null;
        const rect = canvas.getBoundingClientRect();
        const x = sample.x - rect.left, y = sample.y - rect.top;
        if (sample === wheel) {
            app.call("push_wheel", x, y, dx, dy);
            dx = dy = 0;
        } else if (sample === mouse) app.call("push_pointer_move", x, y);
        else app.call("push_touch", sample.id, MOVE, x, y, sample.time);
    }
    function move(ev) {
        const touch = ev.pointerType === "touch";
        const sample = touch ? held.get(ev.pointerId) : ev.isPrimary ? mouse : null;
        if (!sample) return;
        const x = ev.clientX, y = ev.clientY;
        if (x === sample.x && y === sample.y) return;
        // Hold the original anchor through stationary contact noise. Never round drag positions.
        if (touch && sample.resting && held.size === 1 &&
            Math.abs(x - sample.x) < 0.25 && Math.abs(y - sample.y) < 0.25) return;
        if (pending !== sample) flushInput();
        sample.resting = false;
        sample.x = x;
        sample.y = y;
        sample.time = ev.timeStamp / 1000;
        pending = sample;
        schedule();
    }
    function press(ev) {
        ev.preventDefault();
        flushInput();
        const touch = ev.pointerType === "touch";
        held.set(ev.pointerId, touch ? { id: ev.pointerId, x: ev.clientX, y: ev.clientY, resting: true } : mouse);
        mouse.x = NaN;
        canvas.setPointerCapture(ev.pointerId);
        const rect = canvas.getBoundingClientRect(), x = ev.clientX - rect.left, y = ev.clientY - rect.top;
        const wants = touch ? app.call("push_touch", ev.pointerId, DOWN, x, y, ev.timeStamp / 1000) :
            app.call("push_pointer_down", x, y, ev.button + 1, ev.timeStamp / 1000);
        // The virtual keyboard of iOS only opens within the gesture.
        (wants ? ime : canvas).focus({ preventScroll: true });
        schedule();
    }
    function lose(ev) {
        // `lostpointercapture` also follows every normal release.
        if (!held.delete(ev.pointerId)) return;
        flushInput();
        if (ev.pointerType === "touch") {
            const rect = canvas.getBoundingClientRect();
            app.call("push_touch", ev.pointerId, CANCEL, ev.clientX - rect.left, ev.clientY - rect.top, ev.timeStamp / 1000);
        } else app.call("push_pointer_cancel");
        schedule();
    }
    /** What the canvas and the field for text both listen to. `on` adds the listeners. */
    function listenToKeys(target, on) {
        on(target, "keydown", ev => {
            if (aria.edits(ev.target) && ev.key !== "Tab" && ev.key !== "Escape" &&
                (ev.key !== "Enter" || ev.target.tagName === "TEXTAREA")) return;
            if (composing || ev.isComposing || ev.keyCode === 229 || isClipboardKey(ev)) return;
            const code = keycode(ev);
            if (!code) return;
            const mods = +ev.shiftKey | ((ev.ctrlKey || ev.metaKey) ? 2 : 0) | (ev.altKey ? 4 : 0);
            flushInput();
            const used = app.call("push_key_down", code, mods);
            effects(ev);
            if (used && (keys.has(ev.key) || mods & 2 || target !== ime)) ev.preventDefault();
            schedule();
        });
        on(target, "keyup", ev => {
            const code = keycode(ev);
            if (code) app.call("push_key_up", code);
        });
        // The clipboard is only open while these handlers run.
        for (const type of ["copy", "cut"]) on(target, type, ev => {
            if (aria.edits(ev.target)) return;
            const text = app.receive(`${type}_selection`);
            if (!text) return;
            ev.clipboardData.setData("text/plain", text);
            ev.preventDefault();
            schedule();
        });
        on(target, "paste", ev => {
            if (aria.edits(ev.target)) return;
            const text = ev.clipboardData.getData("text/plain");
            ev.preventDefault();
            if (text) app.send("push_text_input", text);
            schedule();
        });
    }
    /** What the canvas and the elements over it both listen to. */
    function listenToPointer(target, on) {
        on(target, "pointerdown", ev => {
            if (ev.pointerType === "touch" || ev.isPrimary) press(ev);
        });
        on(target, "pointermove", move);
        on(target, "pointerup", ev => {
            flushInput();
            aria.released(ev.timeStamp);
            const rect = canvas.getBoundingClientRect(), x = ev.clientX - rect.left, y = ev.clientY - rect.top;
            if (ev.pointerType === "touch") {
                if (held.delete(ev.pointerId)) app.call("push_touch", ev.pointerId, UP, x, y, ev.timeStamp / 1000);
            } else if (ev.isPrimary) {
                held.delete(ev.pointerId);
                app.call("push_pointer_up", x, y, ev.button + 1);
            }
            effects(ev);
            schedule();
        });
        // Some browsers count the end of a touch as a gesture, but not the pointer that it lifts.
        on(target, "touchend", effects);
        on(target, "pointercancel", lose);
        on(target, "lostpointercapture", lose);
        on(target, "pointerleave", ev => {
            if (ev.relatedTarget === canvas || aria.root.contains(ev.relatedTarget ?? null)) return;
            if (ev.pointerType === "touch" || !ev.isPrimary || held.has(ev.pointerId)) return;
            flushInput();
            mouse.x = NaN;
            app.call("push_pointer_move", -1, -1);
            schedule();
        });
        on(target, "wheel", ev => {
            const factor = ev.deltaMode === 1 ? -1 : ev.deltaMode === 2 ? -canvas.clientHeight / 48 : -1 / 48;
            if (!ev.deltaX && !ev.deltaY) return;
            // Embedded views must decide synchronously whether the parent can scroll.
            if (ownsWheel) {
                ev.preventDefault();
                if (pending !== wheel || wheel.x !== ev.clientX || wheel.y !== ev.clientY ||
                    dx * factor * ev.deltaX < 0 || dy * factor * ev.deltaY < 0) flushInput();
                pending = wheel;
                wheel.x = ev.clientX;
                wheel.y = ev.clientY;
                dx += factor * ev.deltaX;
                dy += factor * ev.deltaY;
            } else {
                flushInput();
                const rect = canvas.getBoundingClientRect();
                if (app.call("push_wheel", ev.clientX - rect.left, ev.clientY - rect.top,
                    factor * ev.deltaX, factor * ev.deltaY)) ev.preventDefault();
            }
            schedule();
        }, { passive: false });
        listenToKeys(target, on);
    }
    /** Listeners of the canvas that is there now. A lost GPU can put another one in its place. */
    let inputs = null;
    function listen() {
        inputs?.abort();
        inputs = new AbortController();
        const { signal } = inputs;
        listenToPointer(canvas, (target, type, fn, options) => target.addEventListener(type, fn, { ...options, signal }));
    }
    listen();
    listenToPointer(aria.root, on);
    listenToKeys(ime, on);
    // A slider of the browser would follow the finger as well.
    on(aria.root, "touchstart", ev => { if (ev.target.type === "range") ev.preventDefault(); }, { passive: false });
    const forward = handle => ev => {
        if (!aria[handle](ev)) return;
        effects(ev);
        schedule();
    };
    on(aria.root, "click", forward("click"));
    on(aria.root, "focusin", forward("focus"));
    on(aria.root, "input", forward("edit"));
    on(aria.root, "compositionend", forward("edit"));
    moved = () => {
        presented.invalidate();
        cursor = "";
        observer.disconnect();
        observer.observe(canvas);
        listen();
        // The old canvas took what its pointers were doing with it.
        if (held.size) app.call("blur");
        held.clear();
        pending = null;
        mouse.x = NaN;
        dx = dy = 0;
        schedule();
    };
    on(window, "blur", () => {
        composing = false;
        ime.value = "";
        held.clear();
        pending = null;
        mouse.x = NaN;
        dx = dy = 0;
        app.send("push_preedit", "");
        // Also takes back what any pointer is doing.
        app.call("blur");
        schedule();
    });

    let committed = null;
    on(ime, "compositionstart", () => { composing = true; committed = null; });
    on(ime, "compositionupdate", ev => { app.send("push_preedit", ev.data || ""); schedule(); });
    on(ime, "compositionend", ev => {
        composing = false;
        app.send("push_preedit", "");
        if (ev.data) app.send("push_text_input", ev.data);
        // Some engines emit a final insertText in the same event turn.
        committed = ev.data;
        setTimeout(() => { committed = null; }, 0);
        ime.value = "";
        schedule();
    });
    on(ime, "beforeinput", ev => {
        if (composing || ev.isComposing) return;
        const code = { deleteContentBackward: 8, deleteContentForward: 127, insertLineBreak: 13, insertParagraph: 13 }[ev.inputType];
        if (!code) return;
        ev.preventDefault();
        app.call("push_key_down", code, 0);
        app.call("push_key_up", code);
        schedule();
    });
    on(ime, "input", ev => {
        if (composing || ev.isComposing) return;
        // Composition commits were sent by compositionend.
        if (ime.value && ime.value !== committed && !/composition/i.test(ev.inputType)) app.send("push_text_input", ime.value);
        ime.value = "";
        schedule();
    });

    resize();
    updateMotion();
    setDarkMode(theme.matches);
    follow();
    say();
    return {
        version: ABI_VERSION,
        get renderer() { return renderer.kind; },
        /** The canvas that shows the view. Another one takes its place if the GPU has to change. */
        get canvas() { return canvas; },
        /** What the renderer did so far, see `createRenderer`. */
        get stats() { return renderer.stats; },
        /** Sentences about effects that this browser leaves out. */
        get reduced() { return [...reduced]; },
        get route() { return route; },
        get diagnostics() { return app.receive("diagnostics"); },
        setDarkMode,
        /** Shows the view of `src`, or the demo without one. A source with errors changes nothing. */
        setDslSource(src) {
            const ok = Boolean(app.send("set_source", src ?? ""));
            if (ok) app.call("push_theme", theme.matches ? 1 : 0);
            schedule();
            return ok;
        },
        navigate(path) {
            app.send("push_route", path);
            schedule();
        },
        destroy() {
            if (signal.aborted) return;
            controller.abort();
            inputs.abort();
            observer.disconnect();
            mediaDpr.removeEventListener("change", resize);
            cancelAnimationFrame(raf);
            clearTimeout(timer);
            ime.remove();
            aria.root.remove();
            for (const [name, value] of oldAttributes) {
                if (value === null) canvas.removeAttribute(name);
                else canvas.setAttribute(name, value);
            }
            renderer.destroy();
            app.close();
        },
    };
}
