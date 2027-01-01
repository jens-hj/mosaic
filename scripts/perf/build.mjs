import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, openSync, closeSync } from "node:fs";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { hash, web, workloads } from "./workloads.mjs";

export const home = "/tmp/mosaic-blood/perf";
export const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
export const resolve = (ref) => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
export const json = (file) => JSON.parse(readFileSync(file, "utf8"));
export const save = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
export const fail = (msg) => Object.assign(Error(msg), { exit: 1 });
export function frozen(base, head) {
    const paths = ["scripts/perf", "perf", "web/test_page.mjs"];
    assert(!git("status", "--porcelain", "--", ...paths), "dirty harness");
    for (const sha of [base, head])
        assert(!git("diff", "--name-only", sha, "--", ...paths), "harness differs from " + sha);
}
export function select(lanes, ids) {
    const items = lanes.flatMap((lane) =>
        workloads.filter((w) => w.lanes.includes(lane) && ids.includes(w.id)).map((w) => ({ lane, w })),
    );
    for (const id of ids)
        assert(
            items.some((x) => x.w.id === id),
            "no workload " + id + " in selected lanes",
        );
    for (const lane of lanes)
        assert(
            items.some((x) => x.lane === lane),
            "unsupported lane " + lane,
        );
    return items;
}
export function options(flags) {
    const opts = Object.fromEntries(flags.split(" ").map((k) => [k, { type: "string" }]));
    const { values, positionals } = parseArgs({ options: opts, allowPositionals: true });
    return { ...values, args: positionals };
}
export function selection(opts, lanes) {
    const ls = opts.lane
        ? [opts.lane]
        : opts.workload
          ? (workloads.find((w) => w.id === opts.workload)?.lanes ?? [])
          : lanes;
    const ids = opts.workload
        ? [opts.workload]
        : workloads.filter((w) => w.lanes.some((l) => ls.includes(l))).map((w) => w.id);
    return select(ls, ids);
}
export async function report(name, cycle, fn) {
    assert.match(cycle, /^\d{4}-\d\d-\d\d-[a-z0-9-]+$/);
    const runs = home + "/" + cycle + "/runs/";
    mkdirSync(runs, { recursive: true });
    const dir = mkdtempSync(runs + name + "-"),
        data = { schema: 1, name, cycle, dir, argv: process.argv.slice(2), builds: [], results: [] };
    console.log(dir + "/report.json");
    try {
        await fn(data);
        data.exit = 0;
    } catch (e) {
        data.error = e.message;
        data.exit = e.exit ?? 2;
        data.stack = e.stack;
        throw e;
    } finally {
        save(dir + "/report.json", data);
    }
}
export function cli(main) {
    main().catch((e) => {
        console.error(e.message);
        process.exitCode = e.exit ?? 2;
    });
}
const expand = (s) =>
    s.split(",").flatMap((part) => {
        const [a, b = a] = part.split("-").map(Number);
        return Array.from({ length: b - a + 1 }, (_, i) => a + i);
    });
export function eligibleCpus(first, allowed, mask) {
    const cpus = expand(allowed).filter((n) => n >= first && n <= 15);
    // Without a P-core PMU mask, one CPU prevents migration between unknown PMUs.
    if (mask === null) return cpus.slice(0, 1);
    const performance = expand(mask);
    return cpus.filter((n) => performance.includes(n));
}
export function performanceCpus(first) {
    const allowed = readFileSync("/proc/self/status", "utf8").match(/^Cpus_allowed_list:\s*(.+)$/m)[1];
    const path = "/sys/devices/cpu_core/cpus";
    return eligibleCpus(first, allowed, existsSync(path) ? readFileSync(path, "utf8").trim() : null);
}
export function runBuild(root, env, log, cmd, args, affinity = "2-15") {
    const fd = openSync(log, "a");
    try {
        const r = spawnSync("taskset", ["-c", affinity, "nice", "-n", "19", "ionice", "-c", "3", cmd, ...args], {
            cwd: root,
            env,
            stdio: ["ignore", fd, fd],
        });
        if (r.status !== 0) throw Error(cmd + " failed, see " + log);
    } finally {
        closeSync(fd);
    }
}
export function fingerprint(root, paths) {
    return hash(
        JSON.stringify(
            paths
                .slice()
                .sort()
                .map((p) => [p, hash(readFileSync(root + "/" + p))]),
        ),
    );
}
export function build(ref, items, data) {
    const sha = resolve(ref),
        parent = home + "/builds/" + sha;
    mkdirSync(parent, { recursive: true });
    const root = mkdtempSync(parent + "/tree-"),
        env = { ...process.env, BLOOD_DB: root + ".db" };
    const log = data.dir + "/build-" + data.builds.length + ".log",
        files = [];
    const run = (cmd, ...args) => runBuild(root, env, log, cmd, args);
    const archive = execFileSync("git", ["archive", sha], { maxBuffer: 256 * 1024 * 1024 });
    execFileSync("tar", ["-x", "-C", root], { input: archive });
    run("git", "init", "-q");
    mkdirSync(root + "/build", { recursive: true });
    const rows = items.filter((i) => web.includes(i.lane));
    if (rows.length) {
        run("just", "build-site");
        if (rows.some((i) => i.w.fixture.endsWith(".mosaic"))) {
            run("just", "build-wasm");
            files.push("build/mosaic_web.wasm");
        }
        if (data.name === "trace" && rows.some((i) => i.lane !== "web-node")) {
            for (const [name, target] of [
                ["landing", "examples/landing_web"],
                ["mosaic_web", "packages/mosaic_web"],
            ]) {
                if (name === "mosaic_web" && !rows.some((i) => i.w.fixture.endsWith(".mosaic"))) continue;
                files.push("build/" + name + ".profile.wasm");
                run(
                    "env",
                    "BLOOD_CC=" + (env.MOSAIC_WASM_CC ?? "clang"),
                    "blood",
                    "build",
                    target,
                    "--symbols",
                    "--target",
                    "wasm32-unknown-unknown",
                    "--emit",
                    "cdylib",
                    "-o",
                    "build/" + name + ".profile.wasm",
                );
            }
        }
        files.push(
            "build/landing.wasm",
            ...readdirSync(root + "/build/site", { recursive: true, withFileTypes: true })
                .filter((f) => f.isFile())
                .map((f) => f.parentPath.slice(root.length + 1) + "/" + f.name),
        );
    }
    const native = items.filter((i) => i.lane.startsWith("native"));
    if (native.length) {
        run(
            "clang",
            "-shared",
            "-fPIC",
            "-O2",
            "-Wall",
            "-Werror",
            process.cwd() + "/scripts/perf/native_shim.c",
            "-o",
            "build/perf.so",
            "-ldl",
        );
        files.push("build/perf.so");
        for (const binary of new Set(
            native.map((i) => (i.w.id.startsWith("scene/") ? "mosaic_preview" : i.w.fixture)),
        )) {
            run("blood", "build", binary + ".main", "-o", "build/" + binary);
            files.push("build/" + binary);
        }
    }
    if (items.some((i) => i.lane === "core")) {
        cpSync("scripts/perf/bench", root + "/packages/perf_bench", { recursive: true });
        const path = root + "/workspace.blood";
        writeFileSync(
            path,
            readFileSync(path, "utf8").replace("members: [", 'members: [\n        "packages/perf_bench",'),
        );
        run("blood", "build", "perf_bench.main", "-o", "build/bench");
        files.push("build/bench");
    }
    const result = { sha, root, files, digest: fingerprint(root, files) };
    data.builds.push(result);
    return result;
}
export function verify(b) {
    assert.equal(fingerprint(b.root, b.files), b.digest, "build digest changed");
}
