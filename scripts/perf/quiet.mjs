import { readFileSync, readdirSync, mkdirSync, openSync, closeSync } from "node:fs";
import { spawnSync, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { free, unavailable } from "./browser.mjs";
import { home, performanceCpus } from "./build.mjs";

const read = (path) => readFileSync(path, "utf8").trim();
const waitSeconds = 180;
export function isQuiet({ busy, samples }) {
    return busy <= 0.15 && samples.every((s) => !s.claimed && s.gpu <= 10 && s.clock);
}
export async function quiet(data, run) {
    mkdirSync(home, { recursive: true });
    const fd = openSync(home + "/timing.lock", "a");
    try {
        const deadline = performance.now() + waitSeconds * 1000;
        const lock = spawnSync("flock", ["-w", String(waitSeconds), "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
        if (lock.status !== 0) throw unavailable("timing lock busy");
        const cores = performanceCpus(4);
        if (!cores.length) throw unavailable("no P cores");
        execFileSync("taskset", ["-apc", cores.join(","), String(process.pid)]);
        const card = readdirSync("/sys/class/drm").find(
            (x) => /^card\d+$/.test(x) && read("/sys/class/drm/" + x + "/device/vendor") === "0x1002",
        );
        if (!card) throw unavailable("GPU telemetry missing");
        const base = "/sys/class/drm/" + card + "/device/";
        const hz = Number(execFileSync("getconf", ["CLK_TCK"]));
        function snapshot() {
            const cpu = read("/proc/stat")
                .split("\n")
                .filter((l) => /^cpu\d+ /.test(l) && cores.includes(+l.split(" ")[0].slice(3)));
            const ticks = cpu.reduce((sum, line) => {
                const [u, n, s, idle, wait, irq, soft, steal] = line.trim().split(/\s+/).slice(1).map(Number);
                return sum + u + n + s + irq + soft + steal;
            }, 0);
            const ours = read("/proc/self/stat")
                .split(") ")[1]
                .split(" ")
                .slice(11, 15)
                .reduce((a, b) => a + Number(b), 0);
            return {
                time: performance.now(),
                ticks,
                ours,
                gpu: Number(read(base + "gpu_busy_percent")),
                clock: read(base + "pp_dpm_sclk")
                    .split("\n")
                    .find((t) => t.includes("*")),
                claimed: !free() || !free("cpu"),
            };
        }
        const load = (a, b) =>
            Math.max(0, ((b.ticks - a.ticks - b.ours + a.ours) * 1000) / hz / (b.time - a.time) / cores.length);
        data.cores = cores;
        while (performance.now() + 5000 <= deadline) {
            const samples = [snapshot()];
            for (let i = 0; i < 5; i++) {
                await delay(1000);
                samples.push(snapshot());
            }
            const busy = load(samples[0], samples.at(-1));
            data.quiet = { samples, busy };
            if (performance.now() <= deadline && isQuiet(data.quiet)) return await run({ snapshot, load });
        }
        throw unavailable("host not quiet for 5 seconds within " + waitSeconds + " seconds");
    } finally {
        closeSync(fd);
    }
}
