// A page for the Node tests: just enough DOM, history and time to mount the real module. The fake
// canvas records what is drawn on it, and measures text with a width per character.
import { readFile } from "node:fs/promises";

const WIDTHS = { i: 3, W: 12, " ": 3 };
export const textWidth = text => Array.from(text).reduce((sum, c) => sum + (WIDTHS[c] ?? 6), 0);

class ImageData {
    constructor(width, height) {
        Object.assign(this, { width, height, data: new Uint8ClampedArray(4 * width * height) });
    }
}
class DOMMatrix {
    translate() { return this; }
    scale() { return this; }
}

/** 2D context that adds `[method, ...arguments, fillStyle]` to `calls`. */
function fakeContext(canvas, calls) {
    const props = { canvas };
    return new Proxy(props, {
        get(_, name) {
            if (name in props) return props[name];
            return (...args) => {
                calls.push([name, ...args, props.fillStyle]);
                if (name === "getImageData") return new ImageData(args[2], args[3]);
                if (name === "measureText")
                    return { width: textWidth(args[0]), fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 };
                return { addColorStop() {}, setTransform() {} };
            };
        },
        set(_, name, value) { props[name] = value; return true; },
    });
}

function event(type, props = {}) {
    const made = new Event(type, { bubbles: true, cancelable: true });
    for (const [key, value] of Object.entries(props)) Object.defineProperty(made, key, { value });
    return made;
}

/** Session history whose `go` answers later, like in a browser. */
class FakeHistory {
    constructor(page, hash) {
        this.page = page;
        this.entries = [{ state: null, hash }];
        this.at = 0;
    }
    get length() { return this.entries.length; }
    get state() { return this.entries[this.at].state; }
    pushState(state, _, hash) {
        this.entries.splice(++this.at, Infinity, { state: structuredClone(state), hash });
    }
    replaceState(state, _, hash = this.entries[this.at].hash) {
        this.entries[this.at] = { state: structuredClone(state), hash };
    }
    go(delta) {
        const to = this.at + delta;
        if (!this.entries[to]) throw new Error("The page would be left");
        this.page.setTimeout(() => {
            const old = this.entries[this.at].hash;
            this.at = to;
            this.page.window.dispatchEvent(event("popstate"));
            if (this.entries[to].hash !== old) this.page.window.dispatchEvent(event("hashchange"));
        }, 0);
    }
    back() { this.go(-1); }
    forward() { this.go(1); }
    /** The user types another hash. */
    type(hash) {
        this.pushState(null, "", hash);
        this.page.window.dispatchEvent(event("popstate"));
        this.page.window.dispatchEvent(event("hashchange"));
    }
}

/** Mounts `source`, or the demo without one, and returns the page around it. */
export async function openPage(mountMosaicHost, wasm, { source, hash = "", width = 400, height = 300, reducedMotion = true } = {}) {
    const bytes = await readFile(wasm);
    let now = performance.now(), nextId = 1, frames = new Map();
    const timers = new Map(), drawn = [];
    const page = {
        window: Object.assign(new EventTarget(), { devicePixelRatio: 1 }),
        diagnostics: [], events: [], warnings: [],
        setTimeout(fn, ms = 0) {
            timers.set(nextId, { fn, at: now + ms });
            return nextId++;
        },
    };
    const element = tag => {
        const node = Object.assign(new EventTarget(), {
            tag, tagName: tag.toUpperCase(), style: {}, attributes: {}, clientWidth: width, clientHeight: height,
            getAttribute(name) { return this.attributes[name] ?? null; },
            setAttribute(name, value) { this.attributes[name] = value; },
            removeAttribute(name) { delete this.attributes[name]; },
            getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
            focus() {
                if (document.activeElement === node) return;
                document.activeElement = node;
                if (node.parentNode) node.dispatchEvent(event("focusin"));
            },
            after(...nodes) { page.aria = nodes.at(-1); },
            childNodes: [], parentNode: null, said: "",
            insertBefore(child, next) {
                child.remove();
                const { childNodes } = this;
                childNodes.splice(next ? childNodes.indexOf(next) : childNodes.length, 0, child);
                child.parentNode = this;
            },
            replaceChildren(...nodes) {
                for (const child of [...this.childNodes]) child.remove();
                for (const child of nodes) this.insertBefore(child, null);
            },
            remove() {
                const siblings = this.parentNode?.childNodes;
                siblings?.splice(siblings.indexOf(this), 1);
                this.parentNode = null;
            },
            contains(other) {
                for (let at = other; at; at = at.parentNode) if (at === this) return true;
                return false;
            },
            dispatchEvent(ev) {
                if (!Object.hasOwn(ev, "target")) Object.defineProperty(ev, "target", { value: this });
                EventTarget.prototype.dispatchEvent.call(this, ev);
                if (ev.bubbles) this.parentNode?.dispatchEvent?.(ev);
                return !ev.defaultPrevented;
            },
            captured: new Set(),
            setPointerCapture(id) { this.captured.add(id); },
        });
        if (/^(input|textarea|select|option)$/.test(tag)) node.value = "";
        Object.defineProperties(node, {
            firstChild: { get: () => node.childNodes[0] ?? null },
            nextSibling: { get: () => node.parentNode?.childNodes[node.parentNode.childNodes.indexOf(node) + 1] ?? null },
            textContent: {
                get: () => node.said + node.childNodes.map(child => child.textContent).join(""),
                set(text) { node.replaceChildren(); node.said = text; },
            },
        });
        node.calls = [];
        const context = fakeContext(node, node.calls);
        node.getContext = kind => kind === "2d" ? context : null;
        return node;
    };
    const document = Object.assign(new EventTarget(), {
        activeElement: null, fonts: new EventTarget(),
        createElement(tag) {
            const node = element(tag);
            if (tag === "textarea") page.ime = node;
            return node;
        },
    });
    page.fonts = document.fonts;
    page.canvas = element("canvas");
    page.history = new FakeHistory(page, hash);
    Object.assign(globalThis, {
        window: page.window, document, ImageData, DOMMatrix, history: page.history,
        location: { get hash() { return page.history.entries[page.history.at].hash; } },
        matchMedia: () => Object.assign(new EventTarget(), { matches: reducedMotion }),
        getComputedStyle: () => ({ position: "static", zIndex: "auto", touchAction: "none" }),
        ResizeObserver: class { observe() {} disconnect() {} },
        requestAnimationFrame(fn) { frames.set(nextId, fn); return nextId++; },
        cancelAnimationFrame: id => frames.delete(id),
        fetch: async () => new Response(bytes, { status: 200 }),
    });
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, warn: console.warn };
    Object.assign(globalThis, { setTimeout: page.setTimeout, clearTimeout: id => timers.delete(id) });
    console.warn = text => page.warnings.push(text);

    page.app = await mountMosaicHost(page.canvas, "mosaic_web.wasm", {
        onDiagnostics: text => page.diagnostics.push(text), onEvent: ev => page.events.push(ev),
    });
    // Not Object.assign, which would only copy what the getters return now.
    Object.defineProperties(page, Object.getOwnPropertyDescriptors({
        /** Whether a frame is due without any more input. */
        get busy() { return frames.size > 0; },
        /** Milliseconds until the page wakes up by itself. */
        get wake() { return Math.min(...Array.from(timers.values(), t => t.at)) - now; },
        /** Lets `ms` pass, and runs the timers and frames that come due. Returns the frames drawn. */
        pass(ms = 16) {
            const end = now + ms;
            let count = 0;
            for (;;) {
                const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (due) {
                    timers.delete(due[0]);
                    now = Math.max(now, due[1].at);
                    due[1].fn();
                } else if (frames.size && now + 16 <= end) {
                    now += 16;
                    const run = frames;
                    frames = new Map();
                    page.canvas.calls.length = 0;
                    for (const fn of run.values()) fn(now);
                    count++;
                } else break;
            }
            now = end;
            return count;
        },
        /** Runs frames until nothing moves any more. */
        settle() {
            for (let i = 0; i < 200 && page.busy; i++) page.pass(16);
            if (page.busy) throw new Error("The page never settles");
        },
        /** Lines on the canvas after the last frame, as `{ text, x, y }`. */
        get lines() {
            return page.canvas.calls.filter(c => c[0] === "fillText").map(([, text, x, y]) => ({ text, x, y }));
        },
        get texts() { return page.lines.map(l => l.text); },
        /** Elements for screen readers in reading order, as `[role or tag, name or text, element]`. */
        get semantics() {
            const all = [], walk = node => node.childNodes.forEach(child => {
                const { role, "aria-label": name } = child.attributes;
                if (child.tag !== "option") all.push([role ?? child.type ?? child.tag, name ?? child.said, child]);
                walk(child);
            });
            walk(page.aria);
            return all;
        },
        /** The element with this role and name. */
        find(role, name) {
            const found = page.semantics.filter(([r, n]) => r === role && n === name);
            if (found.length !== 1) throw new Error(`${found.length} of ${role} ${name} in ${page.semantics.map(s => s.slice(0, 2).join(" "))}`);
            return found[0][2];
        },
        /** Sends an event to `target` and returns it. */
        send(target, type, props) {
            const sent = event(type, props);
            target.dispatchEvent(sent);
            return sent;
        },
        pointer(type, x, y, props) {
            return page.send(page.canvas, type, {
                pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, clientX: x, clientY: y, ...props,
            });
        },
        click(x, y) {
            page.pointer("pointerdown", x, y);
            page.pointer("pointerup", x, y);
            page.pointer("lostpointercapture", x, y);
        },
        key(key, props) { return page.send(document.activeElement, "keydown", { key, ...props }); },
        type(text) {
            page.ime.value = text;
            page.send(page.ime, "input", { inputType: "insertText" });
        },
        /** Sends `copy`, `cut` or `paste` and returns the clipboard after it. */
        clipboard(type, text = null) {
            const data = { text, getData() { return this.text ?? ""; }, setData(_, value) { this.text = value; } };
            page.send(document.activeElement, type, { clipboardData: data });
            return data.text;
        },
        close() {
            page.app.destroy();
            Object.assign(globalThis, { setTimeout: real.setTimeout, clearTimeout: real.clearTimeout });
            console.warn = real.warn;
        },
    }));
    if (source !== undefined && !page.app.setDslSource(source)) throw new Error(page.app.diagnostics);
    page.settle();
    return page;
}
