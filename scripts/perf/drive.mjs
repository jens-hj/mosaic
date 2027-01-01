import { fakeGPU, record } from "./record.mjs";
const check = (v, m) => {
    if (!v) throw Error(m);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function identity(expected, actual, adapter, live) {
    check(
        expected === actual && live && adapter && !/swiftshader|llvmpipe|software/i.test(adapter),
        "renderer identity: " + JSON.stringify({ expected, actual, adapter, live }),
    );
}

// Expected samples come from the script, independently of the host and build.
export function expected(events, held) {
    const calls = [];
    for (const e of events) {
        const { id, x, y, type } = e;
        if (type.startsWith("pointer")) {
            const phase = ["pointerdown", "pointermove", "pointerup", "pointercancel"].indexOf(type);
            if (!phase) held.set(id, { x, y, rest: true });
            const prev = held.get(id);
            check(prev, "pointer without down");
            if (phase === 1) {
                if (prev.rest && held.size === 1 && Math.abs(x - prev.x) < 0.25 && Math.abs(y - prev.y) < 0.25)
                    continue;
                if (x === prev.x && y === prev.y) continue;
                held.set(id, { x, y, rest: false });
                if (calls.at(-1)?.[0] === "push_touch" && calls.at(-1)[1] === id && calls.at(-1)[2] === 1) calls.pop();
            }
            if (phase > 1) held.delete(id);
            calls.push(["push_touch", id, phase, x, y, e.timeStamp / 1000]);
        } else if (type === "wheel") calls.push(["push_wheel", x, y, -e.dx / 48, -e.dy / 48]);
        else if (type === "keydown")
            calls.push(["push_key_down", e.key === "Escape" ? 27 : e.key.codePointAt(0), e.ctrlKey ? 2 : 0]);
        else if (type === "keyup") calls.push(["push_key_up", e.key === "Escape" ? 27 : e.key.codePointAt(0)]);
        else if (type === "theme") calls.push(["push_theme", +e.dark]);
        else if (type === "font") calls.push(["reset_measures"]);
        else if (type === "text") calls.push(["push_text_input", e.data]);
        else if (type === "compositionupdate") calls.push(["push_preedit", e.data]);
        else if (type === "compositionend") calls.push(["push_preedit", ""], ["push_text_input", e.data]);
    }
    return calls;
}
export function delivered(want, got, tick) {
    function reduced(events) {
        const list = [];
        for (const e of events) {
            const prev = list.at(-1);
            if (e[0] === "push_touch" && e[2] === 1 && prev?.[0] === e[0] && prev[1] === e[1] && prev[2] === 1)
                list.pop();
            if (e[0] === "push_wheel" && prev?.[0] === e[0] && prev[1] === e[1] && prev[2] === e[2]) {
                prev[3] += e[3];
                prev[4] += e[4];
            } else list.push([...e]);
        }
        return list;
    }
    check(
        same(reduced(want), reduced(got)),
        "input at " + tick + " expected " + JSON.stringify(want) + " received " + JSON.stringify(got),
    );
}
function dispatch(canvas, e) {
    let target = canvas,
        type = e.type;
    if (type === "font") {
        target = document.fonts;
        type = "loadingdone";
    }
    if (type === "visibility") {
        Object.defineProperty(document, "hidden", { value: e.hidden, configurable: true });
        target = document;
        type = "visibilitychange";
    }
    if (type === "resize" || type === "scale") {
        target = window;
        type = "resize";
    }
    if (type === "text" || type.startsWith("composition")) {
        target = document.activeElement;
        if (type === "text") {
            type = "input";
            target.value = e.data;
        }
    }
    if (type === "copy" || (e.ctrlKey && type.startsWith("key"))) target = document.activeElement;
    const ev = new Event(type, { cancelable: true, bubbles: true });
    for (const [k, v] of Object.entries({
        ...e,
        clientX: e.x,
        clientY: e.y,
        pointerId: e.id,
        button: 0,
        isPrimary: e.id === 1,
        deltaX: e.dx,
        deltaY: e.dy,
        deltaMode: 0,
    }))
        if (k !== "type") Object.defineProperty(ev, k, { value: v });
    target.dispatchEvent(ev);
}

export async function drive(w, canvas, host, stream, wasm, backend, source, trace, capture) {
    const node = backend === "web-node",
        kind = node ? "webgpu" : backend;
    if (node) {
        canvas.dataset = {};
        fakeGPU(canvas);
    }
    const meter = record(canvas, kind, trace),
        c = meter.totals;
    let [width, height, scale] = w.viewport,
        now = 1000,
        next = 0,
        events = [],
        state,
        last,
        busy = false;
    const callbacks = new Map(),
        timers = new Map(),
        held = new Map(),
        kinds = {},
        tiles = new Map(),
        states = [];
    const theme = new EventTarget(),
        realTimer = globalThis.setTimeout;
    let restores = 0,
        selection = null;
    theme.matches = false;
    Object.assign(globalThis, {
        ResizeObserver: class {
            observe() {}
            disconnect() {}
        },
        requestAnimationFrame(fn) {
            callbacks.set(++next, fn);
            return next;
        },
        cancelAnimationFrame(id) {
            callbacks.delete(id);
        },
        setTimeout(fn, delay = 0) {
            timers.set(++next, { fn, at: now + delay });
            return next;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        matchMedia: (q) =>
            q.includes("color-scheme")
                ? theme
                : Object.assign(new EventTarget(), { matches: q.includes("motion") && w.motion === "reduce" }),
    });
    Object.defineProperty(performance, "now", { value: () => now, configurable: true });
    Object.defineProperty(window, "devicePixelRatio", { get: () => scale, configurable: true });
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
    canvas.setPointerCapture = () => {};
    const instantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = async (...args) => {
        const { instance } = await instantiate(...args);
        return {
            instance: {
                exports: Object.fromEntries(
                    Object.entries(instance.exports).map(([k, v]) => [
                        k,
                        typeof v === "function"
                            ? (...a) => {
                                  c.wasm_calls++;
                                  return v(...a);
                              }
                            : v,
                    ]),
                ),
            },
        };
    };
    const proto = host.MosaicModule.prototype,
        { call, send, frame, tick } = proto;
    proto.call = function (name, ...args) {
        if (name === "reset_quad_batches") restores++;
        if (/^push_(touch|pointer|wheel|key|theme|resize)|^reset_measures$/.test(name)) events.push([name, ...args]);
        return call.call(this, name, ...args);
    };
    proto.send = function (name, ...args) {
        if (["push_preedit", "push_text_input"].includes(name)) events.push([name, ...args]);
        return send.call(this, name, ...args);
    };
    proto.tick = function (dt) {
        if (busy) c.layout_settles++;
        const meta = tick.call(this, dt);
        busy = meta.unmeasured;
        return meta;
    };
    proto.frame = function (...a) {
        const f = frame.apply(this, a);
        state = { text: [], lens: null, scroll: null };
        for (const cmd of stream.decodeCommands(f.words, f.pool)) {
            c.abi_cmds++;
            kinds[cmd.op] = (kinds[cmd.op] ?? 0) + 1;
            if (cmd.op === stream.UPLOAD_QUAD_BATCH) tiles.set(cmd.id, cmd.count);
            if (cmd.op === stream.DRAW_QUAD_BATCH) {
                c.tiles += tiles.get(cmd.id);
                state.scroll ??= cmd.origin[1];
            }
            if (cmd.op === stream.DRAW_SURFACE && cmd.glass && cmd.shadows.length && cmd.material[9] > 0)
                state.lens = cmd.rect;
            if (cmd.op === stream.TEXT) state.text.push(...cmd.lines.map((l) => l.text));
        }
        return f;
    };
    const app = await host.mountMosaicHost(canvas, wasm, { forceBackend: kind });
    if (source) check(app.setDslSource(source), app.diagnostics);
    const start = now + w.warmup_ms;
    let first;
    for (let t = -w.warmup_ms; t < w.active_ms + w.settle_ms; t += 16) {
        now = start + t;
        events = [];
        const script = w.trace.filter((e) => e.at === t).map((e) => ({ ...e, timeStamp: now }));
        const want = expected(script, held);
        for (const e of script) {
            if (e.type === "copy")
                dispatch(canvas, {
                    ...e,
                    clipboardData: {
                        setData(type, value) {
                            selection = value;
                        },
                    },
                });
            else if (e.type === "theme") {
                theme.matches = e.dark;
                theme.dispatchEvent(new Event("change"));
            } else if (e.type === "contextloss") {
                const before = restores;
                await meter.drain?.();
                meter.lose(realTimer);
                for (let retry = 0; retry < 500 && restores === before; retry++)
                    await new Promise((resolve) => (node ? setImmediate(resolve) : realTimer(resolve, 10)));
                check(restores === before + 1, "context restore timeout");
            } else if (e.type === "navigate") app.navigate(e.route);
            else {
                if (e.type === "resize" || e.type === "scale") {
                    width = e.w ?? width;
                    height = e.h ?? height;
                    scale = e.scale ?? scale;
                    want.push(["push_resize", width, height, scale]);
                }
                dispatch(canvas, e);
            }
        }
        for (const [id, timer] of timers)
            if (timer.at <= now) {
                timers.delete(id);
                c.wakes++;
                timer.fn();
                check(c.wakes < 10000, "timer watchdog");
            }
        const work = [...callbacks.values()];
        callbacks.clear();
        const before = app.stats.frames;
        for (const fn of work) {
            c.wakes++;
            fn(now);
        }
        delivered(want, events, t);
        identity(kind, canvas.dataset.renderer, meter.adapter, app.canvas === canvas && (node || canvas.isConnected));
        if (app.stats.frames > before) {
            meter.endFrame?.();
            if (capture) last = await capture(canvas);
        }
        if (capture) states.push(last);
        if (t === -16) first = state;
    }
    await meter.drain?.();
    check(!meter.lost, "device lost: " + meter.lost);
    const pending = { frames: callbacks.size, timers: timers.size, measurements: busy, fonts: document.fonts.status };
    check(!held.size, "pointer held");
    check(
        w.lifecycle !== "quiescent" || !(callbacks.size || timers.size || busy || pending.fonts === "loading"),
        "pending " + JSON.stringify(pending),
    );
    c.captures = app.stats.snaps;
    const { route, scroll, lens, slider } = w.expect;
    if (route) check(app.route === route, "route " + app.route + " expected " + route);
    if (scroll) check(first.scroll - state.scroll === scroll, "scroll " + [first.scroll, state.scroll]);
    if (lens)
        check(
            lens.every((v, i) => Math.abs(state.lens[i] - first.lens[i] - v) < 0.01),
            "lens " + [first.lens, state.lens],
        );
    if (slider)
        check(
            state.text.includes(slider) && !first.text.includes(slider),
            "slider did not change " + JSON.stringify(state.text),
        );
    if (w.expect.selection) {
        check(selection === w.expect.selection, "selection " + selection + " text=" + JSON.stringify(state.text));
        check(state.text.join("").includes(selection), "text mismatch");
        const wake = Math.min(...Array.from(timers.values(), (timer) => timer.at - now));
        check(wake > 0 && wake <= 1000, "missing caret wake " + wake);
        pending.wake = wake;
    }
    const result = { ...meter, selection, kinds, states, pending, route: app.route, first, state };
    delete result.lose;
    delete result.drain;
    delete result.endFrame;
    app.destroy();
    return result;
}
