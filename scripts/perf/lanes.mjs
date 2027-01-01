import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { browser, gpuGuard, radv, virtual, unavailable, live } from "./browser.mjs";
import { coverage } from "./ratchet.mjs";
import { hash } from "./workloads.mjs";
import { json, runBuild } from "./build.mjs";

export function image(bytes, width, height, channels, dir) {
    if (bytes.length !== width * height * channels || !bytes.some((v, i) => v !== bytes[i % channels]))
        throw Error("blank or truncated canvas");
    const id = hash(bytes);
    if (dir) writeFileSync(dir + "/" + id, bytes);
    return { width, height, channels, id };
}
export function native(root, lane, w, dir, images) {
    const gpu = lane === "native-gpu",
        idle = lane === "native-idle",
        scene = w.id.startsWith("scene/");
    if (gpu) gpuGuard();
    const [width, height, scale] = w.viewport;
    const exe = root + "/build/" + (scene ? "mosaic_preview" : w.fixture);
    const args = scene ? ["--once", process.cwd() + "/" + w.fixture] : [];
    const folder = mkdtempSync(dir + "/native-"),
        log = folder + "/events",
        ppm = folder + "/frame.ppm";
    const env = {
        ...process.env,
        VK_DRIVER_FILES: gpu ? radv : process.env.MOSAIC_LVP_ICD,
        LP_NUM_THREADS: "2",
        MOSAIC_WGPU_LOG: "1",
    };
    for (const key of [
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "WAYLAND_SOCKET",
        "MOSAIC_HEADLESS",
        "MOSAIC_HEADLESS_EVENTS",
        "MOSAIC_MAX_FRAMES",
        "MOSAIC_DUMP_PPM",
        "MOSAIC_INSPECT",
    ])
        delete env[key];
    const shim = ["env", "LD_PRELOAD=" + root + "/build/perf.so", "PERF_LOG=" + log];
    if (!idle)
        Object.assign(env, {
            MOSAIC_HEADLESS: "1",
            MOSAIC_HEADLESS_SIZE: width + "x" + height,
            MOSAIC_HEADLESS_SCALE: String(scale),
            MOSAIC_HEADLESS_EVENTS: scene ? "" : w.trace.join(";"),
            MOSAIC_MAX_FRAMES: String(w.expect.frames ?? 1),
            ...(images ? { MOSAIC_DUMP_PPM: ppm, PERF_FRAMES: ppm } : {}),
        });
    const cmd = idle
        ? [
              "xvfb-run",
              "-a",
              "-s",
              "-screen 0 1400x1000x24",
              "timeout",
              "13s",
              ...shim,
              "SDL_VIDEO_DRIVER=x11",
              "PERF_IDLE=1",
              exe,
          ]
        : [...shim, exe, ...args];
    const r = spawnSync(cmd[0], cmd.slice(1), { env, cwd: root, timeout: 60000, encoding: "utf8" });
    const adapter = r.stderr?.match(/adapter=(.+?) driver=/)?.[1];
    if (
        !adapter ||
        (gpu ? !/radeon|radv/i.test(adapter) : !adapter.includes("llvmpipe")) ||
        r.status !== (idle ? 124 : 0)
    )
        throw Error("native identity or launch failed " + r.status + " " + r.stderr?.slice(-500));
    const lines = readFileSync(log, "utf8").trim().split("\n");
    if (!lines[0].startsWith("start ")) throw Error("shim not active");
    if (idle) {
        const times = lines.filter((x) => x.startsWith("submit ")).map((x) => Number(x.slice(7)) / 1e9);
        if (!times.some((t) => t < 3)) throw Error("idle missing startup coverage");
        return { adapter, totals: { presents: times.filter((t) => t >= 3 && t < 13).length }, times };
    }
    const result = JSON.parse(lines.pop());
    const states = [];
    if (images)
        for (let i = 0; i < result.totals.presents; i++) {
            const path = ppm + "." + i;
            const raw = readFileSync(path),
                match = raw
                    .subarray(0, 64)
                    .toString()
                    .match(/^P6\n(\d+) (\d+)\n255\n/);
            const frame = image(raw.subarray(match[0].length), +match[1], +match[2], 3, images);
            if (frame.width !== width * scale || frame.height !== height * scale) throw Error("native dimensions");
            states.push(frame);
            rmSync(path);
        }
    return {
        ...result,
        adapter,
        states,
        passes: lines.slice(1),
        gpu_ms: null,
        limits: "RGB only. Script advances on present. Idle requires Xvfb.",
    };
}
function core(root, w, dir, trace) {
    const folder = mkdtempSync(dir + "/core-"),
        path = folder + "/receipt.json",
        log = folder + "/profile.log";
    runBuild(root, { ...process.env, BLOOD_DB: root + ".db" }, log, "blood", [
        "profile",
        "perf_bench.main",
        "--alloc",
        "--save",
        path,
        "--",
        w.fixture,
    ]);
    let lines = null;
    if (trace) {
        if (spawnSync("which", ["perf"]).status !== 0) lines = "perf missing on PATH, only allocation sites available";
        else {
            runBuild(root, { ...process.env, BLOOD_DB: root + ".db" }, log, "blood", [
                "profile",
                "perf_bench.main",
                "--lines",
                "--",
                w.fixture,
            ]);
            lines = log;
        }
    }
    const { checksum, insns: instructions, heap_allocs, buffer_copies } = json(path);
    if (!checksum || !instructions || ![instructions, heap_allocs, buffer_copies].every(Number.isSafeInteger))
        throw unavailable("missing PMU or allocation counts in " + path);
    return { totals: { instructions, heap_allocs, buffer_copies }, checksum, log, lines };
}
export async function collect(build, { lane, w }, dir, trace = false, images = null) {
    let result;
    if (lane === "core") return core(build.root, w, dir, trace);
    if (lane === "web-node")
        result = JSON.parse(
            execFileSync(process.execPath, ["scripts/perf/node.mjs", build.root, w.id, trace ? "trace" : ""], {
                timeout: 60000,
                maxBuffer: 64 * 1024 * 1024,
            }),
        );
    else if (lane.startsWith("native")) result = native(build.root, lane, w, dir, images);
    else result = await browser(lane, (ctx) => virtual(ctx, build.root, w, trace, images));
    if (lane !== "native-idle") coverage(result.totals);
    return result;
}
export async function smoke(build, lane, w) {
    return browser(lane, (ctx) => live(ctx, build.root, w, true));
}
