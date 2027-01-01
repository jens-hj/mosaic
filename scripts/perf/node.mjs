import { openPage } from "../../web/test_page.mjs";
import { drive } from "./drive.mjs";
import { readFileSync } from "node:fs";
import { workloads } from "./workloads.mjs";
const [root, id, mode] = process.argv.slice(2);
const w = workloads.find((w) => w.id === id);
const scene = w.fixture.endsWith(".mosaic");
const base = root + "/build/site/web/";
const host = await import(base + "mosaic_host.js"),
    stream = await import(base + "mosaic_stream.js");
const [width, height] = w.viewport;
const wasm = root + "/build/" + (scene ? "mosaic_web" : "landing") + ".wasm";
await openPage(
    async (canvas) => {
        const report = await drive(
            w,
            canvas,
            host,
            stream,
            wasm,
            "web-node",
            scene && readFileSync(w.fixture, "utf8"),
            mode === "trace",
        );
        process.stdout.write(JSON.stringify(report));
        return { destroy() {} };
    },
    wasm,
    { width, height, hash: scene ? "" : "#" + w.fixture },
);
