// The same hooks observe the fake and browser devices. Encoder work becomes
// evidence only at submit. Resource lifetimes and queue writes are immediate.
export const counters = [
    "presents",
    "wakes",
    "passes",
    "page_reloads",
    "logical_attachment_bytes",
    "copy_bytes",
    "upload_bytes",
    "draws",
    "submits",
    "texture_bytes_peak",
    "wasm_calls",
    "captures",
    "tiles",
    "abi_cmds",
    "layout_settles",
];
const area = (size) => (size.width ?? size[0]) * (size.height ?? size[1]) * (size.depthOrArrayLayers ?? size[2] ?? 1);
const stride = (format) => {
    if (format === "r8unorm") return 1;
    if (format === "rgba16float") return 8;
    if (/^(bgra|rgba)8unorm(-srgb)?$/.test(format)) return 4;
    throw Error("unmetered texture format " + format);
};
function hook(proto, key, fn) {
    const orig = proto[key];
    proto[key] = function (...args) {
        return fn(this, args, () => orig.apply(this, args));
    };
}
const site = () =>
    new Error().stack
        .split("\n")
        .filter((l) => /mosaic_web(gl)?\.js/.test(l))
        .slice(0, 4)
        .map((l) => l.trim().replace(/(file|http):.*\/mosaic_/, "mosaic_"))
        .join(" ← ");

export function fakeGPU(canvas) {
    class GPUTexture {
        constructor({ size: [width, height], format }) {
            Object.assign(this, { width, height, format });
        }
        createView() {
            return {};
        }
        destroy() {}
    }
    class GPUCanvasContext {
        configure() {}
        unconfigure() {}
        getCurrentTexture() {
            return new GPUTexture({ size: [canvas.width, canvas.height], format: "rgba8unorm" });
        }
    }
    class GPURenderPassEncoder {
        setPipeline() {}
        setVertexBuffer() {}
        setBindGroup() {}
        setScissorRect() {}
        draw() {}
        end() {}
    }
    class GPUCommandEncoder {
        beginRenderPass() {
            return new GPURenderPassEncoder();
        }
        copyTextureToTexture() {}
        finish() {
            return {};
        }
    }
    class GPUQueue {
        submit() {}
        writeBuffer() {}
        copyExternalImageToTexture() {}
        writeTexture() {}
    }
    class GPUDevice {
        queue = new GPUQueue();
        limits = { maxTextureDimension2D: 16384 };
        lost = new Promise((resolve) => (this.lose = resolve));
        destroy() {
            this.lose({ reason: "destroyed" });
        }
        createTexture(opts) {
            return new GPUTexture(opts);
        }
        createBuffer({ size }) {
            return { size, destroy() {} };
        }
        createShaderModule() {
            return {};
        }
        createRenderPipeline() {
            return {};
        }
        createBindGroupLayout() {
            return {};
        }
        createPipelineLayout() {
            return {};
        }
        createBindGroup() {
            return {};
        }
        createSampler() {
            return {};
        }
        pushErrorScope() {}
        async popErrorScope() {
            return null;
        }
        createCommandEncoder() {
            return new GPUCommandEncoder();
        }
    }
    class GPUAdapter {
        info = { description: "Node recorder" };
        async requestDevice() {
            return new GPUDevice();
        }
    }
    Object.assign(globalThis, {
        GPUDevice,
        GPUAdapter,
        GPUQueue,
        GPUCommandEncoder,
        GPURenderPassEncoder,
        GPUTexture,
        GPUCanvasContext,
        GPUBufferUsage: { COPY_DST: 1, UNIFORM: 2, STORAGE: 4, VERTEX: 8 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 8 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    });
    Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
            gpu: {
                getPreferredCanvasFormat: () => "rgba8unorm",
                requestAdapter: async () => new GPUAdapter(),
            },
        },
    });
    const make = document.createElement;
    document.createElement = (tag) => {
        const el = make(tag),
            get = el.getContext;
        el.getContext = (kind) => (kind === "webgpu" ? new GPUCanvasContext() : get(kind));
        return el;
    };
    const old = canvas.getContext,
        context = new GPUCanvasContext();
    canvas.getContext = (kind) => (kind === "webgpu" ? context : old(kind));
}

export function record(canvas, backend, trace) {
    const totals = Object.fromEntries(counters.map((k) => [k, 0])),
        passes = [],
        pending = [];
    const result = { totals, passes, adapter: null, gpu_ms: null, gpu_reason: "timestamps unavailable" };
    const textures = new Map(),
        previous = new Map();
    let live = 0,
        id = 0;
    function drop(t) {
        live -= textures.get(t)?.bytes ?? 0;
        textures.delete(t);
    }
    function create(t, width, height, format, bytes) {
        drop(t);
        textures.set(t, { id: ++id, width, height, format, bytes });
        live += bytes;
        totals.texture_bytes_peak = Math.max(live, totals.texture_bytes_peak);
    }
    function submit(p) {
        const { id, width, height, bytes, format, load, store } = p;
        p.role = !id ? "screen" : width === canvas.width && height === canvas.height ? "page" : "offscreen";
        if (load && p.role === "page") {
            totals.page_reloads++;
            p.reopen = previous.get(id) === format ? "same-view" : "view-switch";
        }
        previous.set(id, format);
        totals.logical_attachment_bytes += bytes * (+load + +store);
        totals.passes++;
        totals.draws += p.draws;
        if (trace) passes.push(p);
    }
    const screen = () => ({
        id: 0,
        width: canvas.width,
        height: canvas.height,
        bytes: canvas.width * canvas.height * 4,
    });
    if (backend === "webgl2") {
        const gl = canvas.getContext("webgl2", {
                alpha: true,
                premultipliedAlpha: true,
                antialias: false,
                depth: false,
                stencil: false,
            }),
            ext = gl.getExtension("WEBGL_debug_renderer_info");
        result.lose = (realTimer) => {
            const ext = gl.getExtension("WEBGL_lose_context");
            canvas.addEventListener(
                "webglcontextlost",
                () => {
                    textures.clear();
                    live = 0;
                    realTimer(() => ext.restoreContext(), 50);
                },
                { once: true },
            );
            ext.loseContext();
        };
        result.adapter = ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        let target, current, bound, program, scissor;
        const attachments = new Map(),
            programs = new Map();
        const proto = WebGL2RenderingContext.prototype;
        const on = (name, f) =>
            hook(proto, name, (self, a, run) => {
                if (self === gl) f(...a);
                return run();
            });
        for (const name of [
            "drawElements",
            "drawElementsInstanced",
            "drawRangeElements",
            "bufferSubData",
            "texStorage3D",
            "texImage3D",
            "copyTexImage2D",
            "generateMipmap",
        ])
            on(name, () => {
                throw Error("unmetered GL call " + name);
            });
        on("bindTexture", (_, t) => (bound = t));
        on("deleteTexture", drop);
        function allocate(format, w, h, levels = 1) {
            const bpp = new Map([
                [gl.R8, 1],
                [gl.RGBA, 4],
                [gl.RGBA8, 4],
                [gl.SRGB8_ALPHA8, 4],
                [gl.RGBA16F, 8],
                [gl.RGBA32F, 16],
            ]).get(format);
            if (!bpp || levels !== 1) throw Error("unmetered GL storage " + format);
            create(bound, w, h, format, w * h * bpp);
        }
        on("texStorage2D", (_, levels, format, w, h) => allocate(format, w, h, levels));
        on("texImage2D", (_, l, format, w, h, b, f, type, data) => {
            if (typeof b === "object") {
                data = b;
                w = b.width;
                h = b.height;
            }
            allocate(format, w, h);
            if (data) totals.upload_bytes += textures.get(bound).bytes;
        });
        on("texSubImage2D", (...a) => {
            const t = textures.get(bound),
                src = a.at(-1);
            totals.upload_bytes +=
                ((a.length === 7 ? src.width * src.height : a[4] * a[5]) * t.bytes) / (t.width * t.height);
        });
        on("bufferData", (_, a, usage, offset, length) => {
            if (typeof a !== "number") totals.upload_bytes += length ? length * a.BYTES_PER_ELEMENT : a.byteLength;
        });
        on("bindFramebuffer", (kind, fb) => {
            if (kind !== gl.READ_FRAMEBUFFER && target !== fb) {
                current = null;
                target = fb;
            }
        });
        on("framebufferTexture2D", (kind, point, mode, tex) => {
            if (kind !== gl.READ_FRAMEBUFFER) {
                attachments.set(target, tex);
                current = null;
            }
        });
        on("useProgram", (p) => {
            if (!programs.has(p)) programs.set(p, programs.size + 1);
            program = programs.get(p);
        });
        on("scissor", (...rect) => (scissor = rect));
        function work(clear = false) {
            if (!current) {
                const t = target ? textures.get(attachments.get(target)) : screen();
                if (!t) throw Error("unknown framebuffer");
                current = { ...t, load: !clear, store: true, draws: 0, pipelines: [], site: trace && site() };
                submit(current);
            }
            if (!clear) {
                totals.draws++;
                current.draws++;
                if (trace) current.pipelines.push({ program, scissor });
            }
        }
        on("clear", () => work(true));
        for (const k of ["drawArrays", "drawArraysInstanced"]) on(k, () => work());
        on("blitFramebuffer", (x, y, u, v) => {
            totals.copy_bytes += Math.abs((u - x) * (v - y)) * 4;
            work(true);
        });
        on("copyTexSubImage2D", (...a) => (totals.copy_bytes += a[6] * a[7] * 4));
        result.endFrame = () => {
            current = null;
            totals.presents++;
            totals.submits++;
        };
        return result;
    }

    const device = GPUDevice.prototype,
        encoder = GPUCommandEncoder.prototype,
        queue = GPUQueue.prototype;
    const pass = GPURenderPassEncoder.prototype;
    // Refuse new classes of work until the recorder can price them.
    for (const [proto, names] of [
        [pass, ["drawIndexed", "drawIndirect", "drawIndexedIndirect", "executeBundles"]],
        [encoder, ["beginComputePass", "clearBuffer", "copyBufferToTexture"]],
        [device, ["createRenderPipelineAsync", "importExternalTexture"]],
    ]) {
        for (const name of names)
            if (name in proto)
                hook(proto, name, () => {
                    throw Error("unmetered GPU call " + name);
                });
    }
    const views = new WeakMap(),
        pipelines = new WeakMap(),
        work = new WeakMap(),
        screens = new WeakSet();
    let timed,
        pipelineId = 0;
    hook(GPUAdapter.prototype, "requestDevice", async (adapter, args, run) => {
        result.adapter = [adapter.info.vendor, adapter.info.architecture, adapter.info.description]
            .filter(Boolean)
            .join(" ");
        if (trace && adapter.features?.has("timestamp-query"))
            args[0] = { ...args[0], requiredFeatures: ["timestamp-query"] };
        const d = await run();
        result.lose = (realTimer) => {
            textures.clear();
            live = 0;
            d.destroy();
        };
        if (d.features?.has("timestamp-query")) timed = d;
        d.lost.then((info) => {
            if (info.reason !== "destroyed") result.lost = info.message || "lost";
        });
        d.addEventListener?.("uncapturederror", (e) => (result.lost = e.error.message));
        return d;
    });
    hook(device, "createTexture", (_, [o], run) => {
        const t = run();
        if ((o.mipLevelCount ?? 1) !== 1) throw Error("unmetered mip levels");
        create(t, t.width, t.height, t.format, area(o.size) * stride(t.format) * (o.sampleCount ?? 1));
        return t;
    });
    hook(GPUTexture.prototype, "destroy", (t, a, run) => {
        drop(t);
        return run();
    });
    hook(GPUCanvasContext.prototype, "getCurrentTexture", (_, a, run) => {
        const t = run();
        screens.add(t);
        return t;
    });
    hook(GPUTexture.prototype, "createView", (t, [opts], run) => {
        const v = run(),
            meta = screens.has(t) ? screen() : textures.get(t);
        if (!meta) throw Error("unknown texture");
        views.set(v, { ...meta, format: opts?.format ?? t.format });
        return v;
    });
    hook(device, "createRenderPipeline", (_, [o], run) => {
        const p = run();
        pipelines.set(p, [++pipelineId, o.vertex.entryPoint, o.fragment.entryPoint].join("/"));
        return p;
    });
    hook(device, "createCommandEncoder", (_, a, run) => {
        const e = run();
        work.set(e, { passes: [], copies: 0 });
        return e;
    });
    hook(encoder, "beginRenderPass", (e, [o], run) => {
        if (o.colorAttachments.length !== 1 || o.depthStencilAttachment) throw Error("unmetered attachments");
        const a = o.colorAttachments[0],
            p = {
                ...views.get(a.view),
                load: a.loadOp === "load",
                store: a.storeOp === "store",
                draws: 0,
                pipelines: [],
                site: trace && site(),
            };
        const batch = work.get(e);
        if (timed) {
            batch.queries ??= timed.createQuerySet({ type: "timestamp", count: 2048 });
            const i = 2 * batch.passes.length;
            o.timestampWrites = { querySet: batch.queries, beginningOfPassWriteIndex: i, endOfPassWriteIndex: i + 1 };
        }
        batch.passes.push(p);
        const rp = run();
        work.set(rp, p);
        return rp;
    });
    hook(pass, "setPipeline", (rp, [p], run) => {
        work.get(rp).pipeline = pipelines.get(p);
        return run();
    });
    hook(pass, "setScissorRect", (rp, a, run) => {
        work.get(rp).scissor = a;
        return run();
    });
    hook(pass, "draw", (rp, a, run) => {
        const p = work.get(rp);
        p.draws++;
        if (trace) p.pipelines.push([p.pipeline, p.scissor]);
        return run();
    });
    hook(encoder, "copyTextureToTexture", (e, [src, dst, size], run) => {
        work.get(e).copies += area(size) * stride(src.texture.format);
        return run();
    });
    hook(encoder, "finish", (e, a, run) => {
        const b = work.get(e);
        if (b.queries) {
            const size = b.passes.length * 16;
            const resolve = timed.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
            const read = timed.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            e.resolveQuerySet(b.queries, 0, size / 8, resolve, 0);
            e.copyBufferToBuffer(resolve, 0, read, 0, size);
            b.drain = async () => {
                await read.mapAsync(GPUMapMode.READ);
                const ns = new BigUint64Array(read.getMappedRange());
                b.passes.forEach((p, i) => (p.gpu_ms = Number(ns[i * 2 + 1] - ns[i * 2]) / 1e6));
                read.unmap();
                read.destroy();
                resolve.destroy();
                b.queries.destroy();
            };
        }
        const cmd = run();
        work.set(cmd, b);
        return cmd;
    });
    hook(queue, "submit", (_, [cmds], run) => {
        const ret = run();
        totals.submits++;
        for (const cmd of cmds) {
            const b = work.get(cmd);
            totals.copy_bytes += b.copies;
            b.passes.forEach(submit);
            if (b.passes.some((p) => !p.id)) totals.presents++;
            if (b.drain) pending.push(b.drain());
        }
        return ret;
    });
    hook(queue, "writeBuffer", (_, [buf, at, data, start = 0, size], run) => {
        const unit = data.BYTES_PER_ELEMENT ?? 1;
        totals.upload_bytes += size === undefined ? data.byteLength - start * unit : size * unit;
        return run();
    });
    for (const [k, i] of [
        ["writeTexture", 3],
        ["copyExternalImageToTexture", 2],
    ])
        hook(queue, k, (_, args, run) => {
            totals.upload_bytes += area(args[i]) * stride(args[+(i === 2)].texture.format);
            return run();
        });
    result.drain = async () => {
        await Promise.all(pending);
        if (timed && pending.length) {
            result.gpu_ms = passes.reduce((s, p) => s + p.gpu_ms, 0);
            result.gpu_reason = "attribution only, summed pass durations";
        }
    };
    return result;
}
