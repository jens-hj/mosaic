// just test-browser. Runs the same specs on every engine and backend, with software rendering only.
import { availableParallelism } from "node:os";
import { defineConfig } from "@playwright/test";

// Each run has a port of its own. The workers read this file again, with the environment of the first.
const port = process.env.MOSAIC_BROWSER_PORT ??= String(20_000 + process.pid % 20_000);
const mesa = process.env.MOSAIC_MESA, software = { ...process.env, LIBGL_ALWAYS_SOFTWARE: "1", GALLIUM_DRIVER: "llvmpipe" };
// Chromium brings SwiftShader for Vulkan. Another driver in the environment would take its place.
const { VK_DRIVER_FILES, VK_ICD_FILENAMES, ...swiftshader } = software;
const angle = ["--use-gl=angle", "--use-angle=swiftshader"];
// Firefox only has WebGL2 with a GL driver, and WebKit does not open a page without one. NixOS keeps its driver in
// /run/opengl-driver, where these builds look. Other systems have nothing there.
const mesaEnv = mesa ? {
    ...software,
    LD_LIBRARY_PATH: [process.env.MOSAIC_GL_LIBS, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
    LIBGL_DRIVERS_PATH: `${mesa}/lib/dri`,
    __EGL_VENDOR_LIBRARY_FILENAMES: `${mesa}/share/glvnd/egl_vendor.d/50_mesa.json`,
    __GLX_VENDOR_LIBRARY_NAME: "mesa",
} : software;

export default defineConfig({
    testDir: ".",
    outputDir: "../../build/browser/results",
    forbidOnly: true,
    // A backend that only works sometimes is broken.
    retries: 0,
    fullyParallel: true,
    // SwiftShader takes every core for a frame. Two pages on the 4 cores of a hosted runner only starve each other.
    workers: Number(process.env.MOSAIC_BROWSER_WORKERS ?? (availableParallelism() < 8 ? 1 : 2)),
    // The landing page takes a while to compile and draw on a processor.
    timeout: 180_000,
    expect: { timeout: 30_000 },
    reporter: [["list"], ["json", { outputFile: "../../build/browser/report.json" }]],
    use: {
        baseURL: `http://127.0.0.1:${port}`,
        viewport: { width: 800, height: 600 },
        colorScheme: "dark",
        contextOptions: { reducedMotion: "reduce" },
        screenshot: "only-on-failure",
    },
    webServer: { command: "node server.mjs", env: { MOSAIC_BROWSER_PORT: port }, url: `http://127.0.0.1:${port}/view.html` },
    projects: [
        { name: "chromium-webgpu", metadata: { backend: "webgpu" }, use: { browserName: "chromium", launchOptions: { env: swiftshader, args: [
            ...angle, "--enable-unsafe-webgpu", "--enable-features=Vulkan", "--ignore-gpu-blocklist", "--use-vulkan=swiftshader",
            "--use-webgpu-adapter=swiftshader"] } } },
        { name: "chromium-webgl2", metadata: { backend: "webgl2" }, use: { browserName: "chromium",
            launchOptions: { env: swiftshader, args: [...angle, "--enable-unsafe-swiftshader"] } } },
        { name: "firefox-webgl2", metadata: { backend: "webgl2" }, use: { browserName: "firefox",
            launchOptions: { env: mesaEnv, firefoxUserPrefs: { "webgl.force-enabled": true } } } },
        { name: "webkit-webgl2", metadata: { backend: "webgl2" }, use: { browserName: "webkit", launchOptions: { env: mesaEnv } } },
    ],
});
