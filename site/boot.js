import { mountMosaicHost } from "./web/mosaic_host.js";

const canvas = document.querySelector("#mosaic");
const backend = new URLSearchParams(location.search).get("backend");
const forceBackend = ["webgpu", "webgl2", "canvas"].includes(backend) ? backend : "auto";

async function loadFonts() {
    // A canvas alone doesn't start CSS font downloads.
    await Promise.allSettled(["Young Serif", "Hanken Grotesk", "DM Mono"].map(
        name => document.fonts.load(`16px "${name}"`),
    ));
    await document.fonts.ready;
}

try {
    await Promise.race([loadFonts(), new Promise(resolve => setTimeout(resolve, 3000))]);
    const host = await mountMosaicHost(canvas, "./landing.wasm", { forceBackend });
    canvas.dataset.renderer = host.renderer;
} catch (error) {
    canvas.hidden = true;
    document.querySelector("#error").hidden = false;
    console.error(error);
}
