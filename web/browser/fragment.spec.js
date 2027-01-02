import { Picture, activity, expect, expectColor, test } from "./page.js";

// Feed the compositor decoded shapes directly. No shader code crosses the frame stream.
async function proof(backend) {
    const { Compositor } = await import("/web/mosaic_renderer.js");
    const { CLEAR, SHAPE, PUSH_CLIP, POP_CLIP, PUSH_LAYER, POP_LAYER, BACKDROP } = await import("/web/mosaic_stream.js");
    const open = backend === "webgpu" ? (await import("/web/mosaic_web.js")).openWebGpu :
        (await import("/web/mosaic_webgl.js")).openWebGl;
    const canvas = document.querySelector("canvas");
    const device = await open(document.createElement("canvas"));
    const engine = device.resident(canvas);
    canvas.dataset.renderer = engine.kind;
    const compositor = new Compositor({ images: new Map(), glyphs: new Map(), revision: 0 }, message => {
        if (message) throw Error(message);
    });
    compositor.engine = engine;
    const wgsl = `
fn mosaic_fill(uv: vec2f, sizePx: vec2f, dpr: f32, p: array<vec4f, 8>) -> vec4f {
    if (p[7].x < 0.0) {
        return vec4f(uv, sizePx.x * dpr / 512.0, p[0].a);
    }
    let q = uv * 2.0 - 1.0;
    let n = vec3f(q, sqrt(max(1.0 - dot(q, q), 0.0)));
    let band = 0.5 + 0.5 * cos(24.0 * n.y + n.x * n.z * 3.0 + p[7].x);
    let light = 0.1 + 0.9 * max(dot(n, normalize(p[2].xyz)), 0.0);
    return vec4f(mix(p[0].rgb, p[1].rgb, band) * light, p[0].a);
}`;
    const glsl = `
vec4 mosaic_fill(vec2 uv, vec2 sizePx, float dpr, vec4 p[8]) {
    if (p[7].x < 0.) return vec4(uv, sizePx.x * dpr / 512., p[0].a);
    vec2 q = uv * 2. - 1.;
    vec3 n = vec3(q, sqrt(max(1. - dot(q, q), 0.)));
    float band = .5 + .5 * cos(24. * n.y + n.x * n.z * 3. + p[7].x);
    float light = .1 + .9 * max(dot(n, normalize(p[2].xyz)), 0.);
    return vec4(mix(p[0].rgb, p[1].rgb, band) * light, p[0].a);
}`;
    const program = await engine.compileFragment(backend === "webgpu" ? wgsl : glsl, 8);
    const clear = { op: CLEAR, color: [0, 0, 0, 1] };
    const outline = { radii: [16, 16, 16, 16], exps: [2, 2, 2, 2], rotation: 0 };
    const shape = (x, geometry, phase) => {
        const params = new Float32Array(32);
        params.set([.03, .12, .7, 1, 1, .53, .07, 1, -.4, -.4, 1, 0]);
        params[28] = phase;
        return { ...outline, op: SHAPE, rect: [x, 16, 128, 128], geometry, sweep: 2 * Math.PI,
            strokes: [], shadows: [], fill: { kind: 1, color: [0, 1, 0, 1] }, fragment: { program, params } };
    };
    const box = shape(16, 0, -1), sphere = shape(176, 1, 0);
    const image = document.createElement("canvas");
    image.width = canvas.width;
    image.height = canvas.height;
    const ctx = image.getContext("2d", { willReadFrequently: true });
    const pixel = (x, y) => Array.from(ctx.getImageData(2 * x, 2 * y, 1, 1).data);
    function draw(...records) {
        const before = compositor.stats.draws;
        compositor.drawRecords([clear, ...records], null, canvas.width, canvas.height, 2);
        ctx.drawImage(canvas, 0, 0);
        return compositor.stats.draws - before;
    }
    const draws = draw(box, sphere);
    const samples = [pixel(80, 80), pixel(16, 16), pixel(240, 80), pixel(184, 24), pixel(48, 80)];
    const limb = [pixel(182.5, 50), pixel(183, 50), pixel(183.5, 50)];
    box.rotation = Math.PI / 2;
    draw(box);
    // Rotate the physical pixel center (96.5, 160.5) around (160, 160).
    const rotated = pixel(79.5, 48);
    box.rotation = 0;
    const clip = { ...outline, op: PUSH_CLIP, rect: [32, 16, 112, 128], inverted: 0 };
    draw({ op: PUSH_LAYER, opacity: .5, masks: [] }, clip, box, { op: POP_CLIP }, { op: POP_LAYER });
    const clipped = [pixel(24, 80), pixel(80, 80)];
    const lens = { ...outline, op: BACKDROP, rect: [204, 44, 72, 72], sigma: 3, scale: 1, translate: [0, 0],
        behind: 1, bezel: 6, thickness: 4, index: 1.5, dispersion: 0, profile: 4, gloss: 0, easePx: 0,
        displacement: { amplitude: 0, width: 1, power: 1, kind: 0 }, kernel: { kind: 0, strength: 0 },
        lights: [], tint: [0, 0, 0, 0], border: null };
    draw(sphere, lens);
    const day = pixel(240, 80);
    draw(sphere, lens);
    const cached = compositor.stats.snaps;
    sphere.fragment.params[28] = Math.PI;
    draw(sphere, lens);
    const night = pixel(240, 80), changed = compositor.stats.snaps;
    const fallback = { ...box, fragment: { program: null }, rect: [64, 64, 32, 32] };
    const ordered = draw(box, fallback, sphere);
    const green = pixel(80, 80);
    const many = draw(...Array.from({ length: 30 }, (_, i) => shape(i * 6, 1, i)));
    engine.dispose();
    return { draws, samples, limb, rotated, clipped, day, night, cached, changed, ordered, green, many,
        uploads: compositor.stats.uploads, unsettled: compositor.unsettled };
}

test("app fragments shade a box and sphere in painter order and invalidate glass on a parameter change", async ({ page }) => {
    await page.route("**/fragment.html", route => route.fulfill({ contentType: "text/html",
        headers: { "Content-Security-Policy": "default-src 'self'" },
        body: '<!doctype html><canvas width="640" height="320"></canvas>' }));
    await page.goto("/fragment.html");
    const result = await page.evaluate(proof, test.info().project.metadata.backend);
    expect(result).toMatchObject({ draws: 1, ordered: 3, many: 1, uploads: 0, unsettled: false, cached: 1, changed: 2 });
    const [center, corner, sphere, outside, left] = result.samples;
    expectColor(corner, [0, 0, 0, 255], 1);
    expectColor(outside, corner, 1);
    expectColor(center, [188, 188, 188, 255], 2);
    expect(left[0]).toBeLessThan(center[0] - 40);
    expectColor(result.rotated, left, 1);
    expect(sphere[0]).toBeGreaterThan(sphere[2] + 100);
    const [off, edge, inside] = result.limb;
    expect(edge[0]).toBeGreaterThan(off[0] + 20);
    expect(edge[0]).toBeLessThan(inside[0] - 20);
    expectColor(result.clipped[0], corner, 1);
    expect(Math.abs(result.clipped[1][0] - 94)).toBeLessThanOrEqual(2);
    expectColor(result.green, [0, 255, 0, 255], 1);
    expect(result.day[0]).toBeGreaterThan(result.night[0] + 60);
    expect(result.night[2]).toBeGreaterThan(result.day[2] + 45);
});

test("the v7 host warms registered fragments, draws sRGB fallbacks and goes idle", async ({ page }) => {
    // WebKit's Playwright screenshot inserts exactly "body {}". Allow only that empty inline rule.
    const style = "style-src 'self' 'sha256-YjaKGiklmzC6wjXA513HAMmzus8VE61XCOT+SmwNZWA='";
    await page.route("**/fills.html", route => route.fulfill({ contentType: "text/html",
        headers: { "Content-Security-Policy": `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; ${style}` },
        body: '<!doctype html><canvas width="800" height="600"></canvas>' }));
    await page.goto("/fills.html");
    const backend = test.info().project.metadata.backend;
    await page.evaluate(async forceBackend => {
        const { mountMosaicHost } = await import("/web/mosaic_host.js");
        window.reductions = [];
        Object.assign(document.querySelector("canvas").style, { position: "fixed", inset: "0", width: "100%", height: "100%" });
        window.fills = await mountMosaicHost(document.querySelector("canvas"), "/mosaic_web.wasm", {
            proof: "fragment", forceBackend, onReduced: message => window.reductions.push(message),
            fragments: [{ id: 65537, name: "test",
                wgsl: "fn mosaic_fill(uv: vec2f, sizePx: vec2f, dpr: f32, p: array<vec4f, 8>) -> vec4f { return p[0] * p[7].w; }",
                glsl: "vec4 mosaic_fill(vec2 uv, vec2 sizePx, float dpr, vec4 p[8]) { return p[0] * p[7].w; }" }],
        });
    }, backend);
    await expect(page.locator("canvas")).toHaveAttribute("data-renderer", backend);
    const shot = await Picture.take(page);
    expectColor(shot.at(80, 80), [0, 255, 0]);
    // Centre is 1.9 radii to the right. Sample between the black and white inner stops.
    for (const x of [240, 400]) {
        expectColor(shot.at(x, 80), [0, 0, 0]);
        const t = (1.9 * 64 - 60 - .5 / shot.dpr) / 96;
        const srgb = 255 * (t - .46) / (.82 - .46);
        expectColor(shot.at(x + 60, 80), [srgb, srgb, srgb]);
    }
    expect(await page.evaluate(() => window.reductions)).toEqual([
        `Mosaic fragment #2 (${backend}) uses its fallback fill. Program not registered.`,
    ]);
    expect(await activity(page, 250)).toEqual({ frames: 0, changes: 0 });
});
