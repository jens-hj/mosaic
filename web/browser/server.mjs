// Serves the built site, and the views of this directory on the same host and module.
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
    ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const files = {
    "/": "build/site/index.html",
    "/view.html": "web/browser/view.html",
    "/mosaic_web.wasm": "build/mosaic_web.wasm",
    "/counter.js": "tools/mosaic_cli/app.js",
    "/counter.mosaic": "examples/counter_mosaic/counter.mosaic",
    "/form.mosaic": "web/browser/form.mosaic",
};

createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    const file = files[pathname] ?? `build/site${normalize(pathname)}`;
    createReadStream(root + file)
        .on("error", () => response.writeHead(404).end())
        .on("open", () => response.setHeader("content-type", types[extname(file)] ?? "text/plain; charset=utf-8"))
        .pipe(response);
}).listen(Number(process.env.MOSAIC_BROWSER_PORT), "127.0.0.1");
