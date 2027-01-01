import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { hash } from "./workloads.mjs";
import { identity } from "./drive.mjs";

export const radv = process.env.MOSAIC_PERF_RADV ?? "/run/opengl-driver/share/vulkan/icd.d/radeon_icd.x86_64.json";
export const unavailable = (reason) => Object.assign(Error(reason), { exit: 3 });
export function free(kind = "gpu") {
    return (
        spawnSync(
            "/mnt/kingston/repos/matter-dashboard/scripts/" + kind + "-free.sh",
            kind === "gpu" ? ["rx9070xt"] : [],
            { stdio: "ignore" },
        ).status === 0
    );
}
export function gpuGuard() {
    if (!free() || !existsSync(radv)) throw unavailable("RX 9070 XT claimed or unavailable");
}
function executable(name) {
    const path = process.env["MOSAIC_PERF_" + name.toUpperCase()] || name;
    return spawnSync("which", [path], { encoding: "utf8" }).stdout?.trim();
}
async function server(root, images, zen) {
    const site = root + "/build/site";
    const srv = createServer(async (req, res) => {
        const path = req.url.split("?")[0];
        if (zen && path === "/zen" && req.method === "POST") {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            zen(Buffer.concat(chunks).toString());
            return res.end();
        }
        if (path === "/pixels" && req.method === "POST" && images) {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const bytes = Buffer.concat(chunks),
                id = hash(bytes);
            if (!existsSync(images + "/" + id)) writeFileSync(images + "/" + id, bytes);
            return res.end(id);
        }
        try {
            if (!/^\/[\w./-]*$/.test(path) || path.includes("..")) throw Error();
            let file = site + path;
            if (path === "/" || path === "/virtual") file = site + "/index.html";
            if (["/drive.mjs", "/record.mjs"].includes(path)) file = "scripts/perf" + path;
            if (/^\/(mosaic_web|landing)(\.profile)?\.wasm$/.test(path)) file = root + "/build" + path;
            const data = readFileSync(file);
            res.setHeader(
                "Content-Type",
                {
                    html: "text/html",
                    js: "text/javascript",
                    mjs: "text/javascript",
                    css: "text/css",
                    woff2: "font/woff2",
                    wasm: "application/wasm",
                }[file.split(".").at(-1)] || "application/octet-stream",
            );
            if (zen && path === "/") {
                return res.end(
                    data.toString() +
                        `<script type="module">
                const c=document.querySelector("#mosaic");
                for(let i=0;i<200 && !c.dataset.renderer;i++) await new Promise(r=>setTimeout(r,50));
                await new Promise(r=>setTimeout(r,1200));
                const gl=c.getContext("webgl2"), ext=gl?.getExtension("WEBGL_debug_renderer_info");
                const adapter=ext&&gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
                await fetch("/zen",{method:"POST",body:JSON.stringify({backend:c.dataset.renderer,adapter,
                    version:navigator.userAgent,visible:c.isConnected&&!c.hidden&&c.width>0})});
                </script>`,
                );
            }
            res.end(path === "/virtual" ? data.toString().replace(/<script.*<\/script>/, "") : data);
        } catch {
            res.writeHead(404);
            res.end();
        }
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    return srv;
}
async function connect(url) {
    const ws = new WebSocket(url),
        pending = new Map();
    await once(ws, "open");
    let id = 0;
    ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (!msg.id) return;
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(Error(msg.error.message));
        else resolve(msg.result);
    };
    const call = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error("DevTools timeout " + method)), 120000);
            pending.set(++id, { resolve, reject, timer });
            ws.send(JSON.stringify({ id, method, params }));
        });
    async function evaluate(expression) {
        const { result, exceptionDetails } = await call("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (exceptionDetails) throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
    }
    return { call, evaluate, close: () => ws.close() };
}
export async function browser(lane, run) {
    gpuGuard();
    const name = lane === "webgpu" ? "brave" : "chromium",
        path = executable(name);
    if (!path) throw unavailable("set MOSAIC_PERF_" + name.toUpperCase());
    const profile = mkdtempSync(tmpdir() + "/mosaic-perf-");
    const flags = [
        "--headless=new",
        "--no-first-run",
        "--disable-background-networking",
        "--disable-component-update",
        "--use-gl=angle",
        "--use-angle=vulkan",
        "--enable-unsafe-webgpu",
        "--ignore-gpu-blocklist",
        "--enable-features=Vulkan",
        "--enable-gpu",
        "--force-color-profile=srgb",
        "--remote-debugging-port=0",
        "--user-data-dir=" + profile,
    ];
    const proc = spawn(path, [...flags, "about:blank"], {
        stdio: "ignore",
        detached: true,
        env: { ...process.env, LD_LIBRARY_PATH: "", VK_DRIVER_FILES: radv },
    });
    let cdp;
    try {
        const file = profile + "/DevToolsActivePort";
        for (let i = 0; i < 300 && !existsSync(file) && proc.exitCode === null; i++) await delay(50);
        if (!existsSync(file)) throw unavailable(name + " failed to start");
        const port = readFileSync(file, "utf8").split("\n")[0];
        let tab;
        for (let i = 0; i < 200 && !tab; i++) {
            await delay(50);
            tab = (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find(
                (t) => t.type === "page",
            );
        }
        if (!tab) throw unavailable("no CDP page");
        cdp = await connect(tab.webSocketDebuggerUrl);
        const info = { path, flags, profile, version: (await cdp.call("Browser.getVersion")).product };
        return await run({ ...cdp, lane, info });
    } finally {
        cdp?.close();
        try {
            process.kill(-proc.pid, "SIGTERM");
        } catch (e) {
            if (e.code !== "ESRCH") throw e;
        }
        if (proc.exitCode === null && proc.signalCode === null) await once(proc, "exit");
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
}
async function page(ctx, root, w, virtual, images, fn) {
    const { call, evaluate, lane } = ctx,
        [width, height, deviceScaleFactor] = w.viewport;
    const srv = await server(root, images);
    const url =
        "http://127.0.0.1:" +
        srv.address().port +
        "/" +
        (virtual ? "virtual" : "") +
        "?backend=" +
        lane +
        "#" +
        (w.id.startsWith("landing/") ? w.fixture : "/");
    try {
        await call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: true });
        await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: w.motion }] });
        await call("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        await call("Page.navigate", { url });
        for (let i = 0; i < 300; i++) {
            if (
                await evaluate(
                    "location.origin===" + JSON.stringify(new URL(url).origin) + ' && document.readyState==="complete"',
                )
            )
                return await fn();
            await delay(50);
        }
        throw Error("load watchdog " + url);
    } finally {
        srv.close();
        srv.closeAllConnections();
    }
}

async function virtualRun(w, lane, source, trace, pixels) {
    await Promise.all(["Young Serif", "Hanken Grotesk", "DM Mono"].map((f) => document.fonts.load('16px "' + f + '"')));
    await document.fonts.ready;
    const { drive } = await import("/drive.mjs");
    // Bind only the readback to the original queue, outside submitted-work counts.
    const submit = globalThis.GPUQueue?.prototype.submit;
    if (lane === "webgpu") {
        const original = GPUCanvasContext.prototype.configure;
        GPUCanvasContext.prototype.configure = function (o) {
            return original.call(this, {
                ...o,
                usage: (o.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC,
            });
        };
    }
    let checked = false;
    const read = async (canvas) => {
        if (checked && !pixels) return;
        checked = true;
        const { width, height } = canvas;
        const data = new Uint8Array(width * height * 4);
        if (lane === "webgpu") {
            const ctx = canvas.getContext("webgpu"),
                { device, format } = ctx.getConfiguration();
            const bytesPerRow = Math.ceil(width / 64) * 256;
            const staging = device.createBuffer({
                size: bytesPerRow * height,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            });
            const enc = device.createCommandEncoder();
            enc.copyTextureToBuffer({ texture: ctx.getCurrentTexture() }, { buffer: staging, bytesPerRow }, [
                width,
                height,
            ]);
            submit.call(device.queue, [enc.finish()]);
            await staging.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(staging.getMappedRange());
            for (let y = 0; y < height; y++)
                data.set(bytes.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
            staging.unmap();
            staging.destroy();
            if (format.startsWith("bgra"))
                for (let i = 0; i < data.length; i += 4) {
                    const b = data[i];
                    data[i] = data[i + 2];
                    data[i + 2] = b;
                }
        } else {
            const gl = canvas.getContext("webgl2"),
                old = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
            gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data);
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, old);
            const stride = width * 4;
            for (let y = 0; y < height / 2; y++) {
                const top = y * stride,
                    bottom = (height - y - 1) * stride,
                    row = data.slice(top, top + stride);
                data.copyWithin(top, bottom, bottom + stride);
                data.set(row, bottom);
            }
        }
        const words = new Uint32Array(data.buffer);
        if (!words.some((v) => v !== words[0])) throw Error("blank canvas");
        if (!pixels) return null;
        const id = await (await fetch("/pixels", { method: "POST", body: data })).text();
        return { width, height, id };
    };
    return drive(
        w,
        document.querySelector("#mosaic"),
        await import("/web/mosaic_host.js"),
        await import("/web/mosaic_stream.js"),
        (source ? "/mosaic_web" : "/landing") + (trace ? ".profile" : "") + ".wasm",
        lane,
        source,
        trace,
        read,
    );
}

export async function virtual(ctx, root, w, trace, images) {
    const source = w.fixture.endsWith(".mosaic") ? readFileSync(w.fixture, "utf8") : null;
    return page(ctx, root, w, true, images, async () => {
        if (trace) {
            await ctx.call("Profiler.enable");
            await ctx.call("Profiler.start");
        }
        const data = await ctx.evaluate(
            "(" + virtualRun.toString() + ")(..." + JSON.stringify([w, ctx.lane, source, trace, !!images]) + ")",
        );
        if (trace) {
            const { profile } = await ctx.call("Profiler.stop");
            data.hot = profile.nodes
                .sort((a, b) => b.hitCount - a.hitCount)
                .slice(0, 40)
                .map(({ callFrame, hitCount }) => ({ ...callFrame, hitCount }));
        }
        return { ...data, browser: ctx.info };
    });
}

async function input(call, events) {
    const fingers = new Map(),
        start = performance.now();
    for (const e of events) {
        await delay(Math.max(0, start + e.at - performance.now()));
        if (e.type.startsWith("pointer")) {
            if (e.type === "pointerup") fingers.delete(e.id);
            else fingers.set(e.id, { id: e.id, x: e.x, y: e.y });
            const type = {
                pointerdown: "touchStart",
                pointermove: "touchMove",
                pointerup: "touchEnd",
                pointercancel: "touchCancel",
            }[e.type];
            if (type === "touchCancel") fingers.clear();
            if (type === "touchEnd" && !fingers.size && e.id === 1 && events.some((a) => a.type === "pointercancel"))
                continue;
            await call("Input.dispatchTouchEvent", { type, touchPoints: [...fingers.values()] });
        } else if (e.type === "wheel")
            await call("Input.dispatchMouseEvent", { type: "mouseWheel", x: e.x, y: e.y, deltaX: e.dx, deltaY: e.dy });
        else if (e.type.startsWith("key"))
            await call("Input.dispatchKeyEvent", {
                type: e.type === "keydown" ? "keyDown" : "keyUp",
                key: e.key,
                code: e.key,
                windowsVirtualKeyCode: 27,
            });
        else if (e.type === "theme")
            await call("Emulation.setEmulatedMedia", {
                features: [
                    { name: "prefers-color-scheme", value: e.dark ? "dark" : "light" },
                    { name: "prefers-reduced-motion", value: "reduce" },
                ],
            });
        else if (["resize", "scale"].includes(e.type))
            await call("Emulation.setDeviceMetricsOverride", {
                width: 401,
                height: 824,
                deviceScaleFactor: e.scale ?? 3,
                mobile: true,
            });
        else if (e.type === "visibility")
            await call("Page.setWebLifecycleState", { state: e.hidden ? "frozen" : "active" });
        else if (e.type === "contextloss")
            await call("Runtime.evaluate", {
                expression: `(()=>{
            const canvas=document.querySelector("#mosaic");
            if (canvas.dataset.renderer==="webgpu") canvas.getContext("webgpu").getConfiguration().device.destroy();
            else {const ext=canvas.getContext("webgl2").getExtension("WEBGL_lose_context");ext.loseContext();setTimeout(()=>ext.restoreContext(),50);}
        })()`,
            });
        else if (e.type === "font")
            await call("Runtime.evaluate", { expression: 'document.fonts.dispatchEvent(new Event("loadingdone"))' });
        else throw Error("unsupported live event " + e.type);
    }
}
export async function live(ctx, root, w, smoke = false) {
    const { call, evaluate, lane } = ctx;
    return page(ctx, root, w, false, null, async () => {
        await call("Performance.enable", { timeDomain: "threadTicks" });
        const cpu = async () =>
            (await call("Performance.getMetrics")).metrics.find((m) => m.name === "ThreadTime").value * 1000;
        for (let i = 0; i < 300 && !(await evaluate('!!document.querySelector("#mosaic")?.dataset.renderer')); i++)
            await delay(50);
        await delay(w.warmup_ms);
        const adapter = await evaluate(
            lane === "webgpu"
                ? 'navigator.gpu.requestAdapter().then(a=>a.info.vendor+" "+a.info.architecture)'
                : '(()=>{const g=document.querySelector("#mosaic").getContext("webgl2");return g.getParameter(g.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL)})()',
        );
        const verify = async () =>
            identity(
                lane,
                await evaluate('document.querySelector("#mosaic").dataset.renderer'),
                adapter,
                await evaluate(
                    '!!document.querySelector("#mosaic").width && !document.querySelector("#mosaic").hidden',
                ),
            );
        await verify();
        if (smoke) {
            await evaluate(`(()=>{
                window.deliveries=[];
                for (const kind of ["pointerdown","pointerup","pointercancel","gotpointercapture","lostpointercapture","keydown","keyup"]) {
                    window.addEventListener(kind,e=>window.deliveries.push([kind,e.isTrusted]),{capture:true,passive:true});
                }
            })()`);
            // Exercise a real resize, CSS scale and focus before the drag.
            await call("Emulation.setDeviceMetricsOverride", {
                width: 401,
                height: 824,
                deviceScaleFactor: 2.625,
                mobile: true,
            });
            await delay(120);
            await call("Emulation.setDeviceMetricsOverride", {
                width: 393,
                height: 852,
                deviceScaleFactor: 3,
                mobile: true,
            });
            await input(call, [
                { type: "keydown", at: 0, key: "Escape" },
                { type: "keyup", at: 16, key: "Escape" },
            ]);
            await delay(250);
        }
        const t = await cpu();
        await input(call, w.trace);
        await delay(w.active_ms - (w.trace.at(-1)?.at ?? 0) + w.settle_ms);
        const main_thread_ms = (await cpu()) - t;
        await verify();
        const deliveries = smoke ? await evaluate("window.deliveries") : null;
        if (
            smoke &&
            (!deliveries.every(([, trusted]) => trusted) ||
                ["keydown", "keyup", "pointerdown", "gotpointercapture", "pointerup", "lostpointercapture"].some(
                    (kind) => deliveries.filter(([k]) => k === kind).length !== 1,
                ))
        )
            throw Error("trusted input or capture failed " + JSON.stringify(deliveries));
        const text = await evaluate("document.body.innerText");
        if (w.expect.slider && !text.includes(w.expect.slider)) throw Error("live slider failed " + text.slice(-400));
        const png = Buffer.from((await call("Page.captureScreenshot", { format: "png" })).data, "base64");
        if (png.length < 5000) throw Error("blank compositor screenshot");
        return { main_thread_ms, adapter, deliveries, image: hash(png), browser: ctx.info };
    });
}

// Gecko is an optional production smoke, outside the Chromium timer lane.
// Keep the Wayland socket private even if the compositor fails to start.
export async function zenSmoke(root) {
    const path = executable("zen") || executable("zen-beta"),
        compositor = executable("weston");
    if (!path || !compositor) return { unavailable: "Zen and headless Weston required" };
    gpuGuard();
    const profile = mkdtempSync(tmpdir() + "/mosaic-zen-");
    const env = {
        ...process.env,
        LD_LIBRARY_PATH: "",
        GDK_BACKEND: "wayland",
        MOZ_ENABLE_WAYLAND: "1",
        WAYLAND_DISPLAY: "mosaic-perf-" + process.pid,
        DRI_PRIME: process.env.DRI_PRIME ?? "pci-0000_03_00_0",
    };
    delete env.DISPLAY;
    delete env.WAYLAND_SOCKET;
    const { promise, resolve } = Promise.withResolvers();
    const srv = await server(root, null, resolve);
    let child, weston;
    try {
        const flags = ["--no-remote", "--profile", profile];
        writeFileSync(
            profile + "/user.js",
            ["zen.welcome-screen.seen", "webgl.force-enabled", "webgl.enable-renderer-query"]
                .map((k) => 'user_pref("' + k + '",true);')
                .join("\n") + '\nuser_pref("webgl.sanitize-unmasked-renderer",false);\n',
        );
        weston = spawn(
            compositor,
            [
                "--backend=headless",
                "--renderer=gl",
                "--no-config",
                "--shell=kiosk-shell.so",
                "--idle-time=0",
                "--socket=" + env.WAYLAND_DISPLAY,
            ],
            { env, detached: true, stdio: "ignore" },
        );
        await delay(1200);
        if (weston.exitCode !== null) throw Error("headless compositor failed");
        child = spawn(path, [...flags, "http://127.0.0.1:" + srv.address().port + "/?backend=webgl2"], {
            env,
            detached: true,
            stdio: "ignore",
        });
        const result = JSON.parse(await Promise.race([promise, delay(30000, null, { ref: false })]));
        if (!result) throw Error("Zen load timeout");
        identity("webgl2", result.backend, result.adapter, result.visible);
        return { ...result, path, flags, profile };
    } catch (e) {
        return { unavailable: e.message };
    } finally {
        srv.close();
        srv.closeAllConnections();
        for (const p of [child, weston])
            if (p?.pid) {
                try {
                    process.kill(-p.pid, "SIGTERM");
                } catch (e) {
                    if (e.code !== "ESRCH") throw e;
                }
            }
        await delay(500);
        rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    }
}
