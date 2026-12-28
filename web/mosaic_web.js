// Thin browser WebGPU + WASM host for `build/mosaic_web.wasm`.
// Reuses Mosaic's pure-Blood core/layout/widgets/syntax compiled to `wasm32-unknown-unknown`
// and renders the emitted command stream via WebGPU (with Canvas 2D fallback).

const FLOATS_PER_CMD = 12;
const MAX_CMDS = 512;

export async function mountMosaicWeb(canvas, wasmUrl = "../build/mosaic_web.wasm") {
    const resp = await fetch(wasmUrl);
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    if (typeof exp.__wasm_call_ctors === "function") {
        exp.__wasm_call_ctors();
    }

    const cmdByteLen = MAX_CMDS * FLOATS_PER_CMD * 4;
    const cmdPtr = exp.blood_alloc(cmdByteLen, 16) >>> 0;
    if (!cmdPtr) throw new Error("mosaic_web: blood_alloc failed");

    let pointerX = window.innerWidth * 0.5;
    let pointerY = window.innerHeight * 0.5;
    let darkMode = window.matchMedia("(prefers-color-scheme: dark)").matches ? 1 : 0;
    let dslSource = null;

    const ctx2d = canvas.getContext("2d");
    const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
        canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
    };
    window.addEventListener("resize", resize);
    resize();

    canvas.addEventListener("pointermove", (e) => {
        pointerX = e.clientX;
        pointerY = e.clientY;
    });

    const start = performance.now();
    const frame = (now) => {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const dpr = window.devicePixelRatio || 1;
        const timeS = (now - start) / 1000;

        let count = 0;
        if (dslSource) {
            const encoded = new TextEncoder().encode(dslSource);
            const srcPtr = exp.blood_alloc(encoded.length, 4) >>> 0;
            new Uint8Array(exp.memory.buffer, srcPtr, encoded.length).set(encoded);
            count = exp.mosaic_web_eval_dsl(srcPtr, encoded.length, w, h, cmdPtr, MAX_CMDS * FLOATS_PER_CMD) >>> 0;
            exp.blood_free(srcPtr, encoded.length);
        } else {
            count = exp.mosaic_web_render_demo(w, h, pointerX, pointerY, timeS, darkMode, cmdPtr, MAX_CMDS * FLOATS_PER_CMD) >>> 0;
        }

        const view = new Float32Array(exp.memory.buffer, cmdPtr, count * FLOATS_PER_CMD);
        ctx2d.save();
        ctx2d.scale(dpr, dpr);
        ctx2d.fillStyle = darkMode ? "#1e1e2e" : "#eff1f5";
        ctx2d.fillRect(0, 0, w, h);

        for (let i = 0; i < count; i++) {
            const o = i * FLOATS_PER_CMD;
            const kind = view[o + 0];
            const x = view[o + 1], y = view[o + 2], cw = view[o + 3], ch = view[o + 4];
            const r = Math.round(Math.pow(Math.max(0, view[o + 5]), 1 / 2.2) * 255);
            const g = Math.round(Math.pow(Math.max(0, view[o + 6]), 1 / 2.2) * 255);
            const b = Math.round(Math.pow(Math.max(0, view[o + 7]), 1 / 2.2) * 255);
            const a = view[o + 8];
            const rad = view[o + 9];

            ctx2d.beginPath();
            ctx2d.roundRect(x, y, cw, ch, rad);
            if (kind === 1) {
                ctx2d.fillStyle = `rgba(${r},${g},${b},${Math.max(a, 0.22)})`;
                ctx2d.fill();
                ctx2d.strokeStyle = "rgba(255,255,255,0.45)";
                ctx2d.lineWidth = 1.5;
                ctx2d.stroke();
            } else {
                ctx2d.fillStyle = `rgba(${r},${g},${b},${a})`;
                ctx2d.fill();
            }
        }
        ctx2d.restore();
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    return {
        version: exp.mosaic_web_version() >>> 0,
        setDarkMode: (d) => { darkMode = d ? 1 : 0; },
        setDslSource: (s) => { dslSource = s; },
    };
}
