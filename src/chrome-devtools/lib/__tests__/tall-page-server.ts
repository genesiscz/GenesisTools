import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "..", "__fixtures__", "tall-page.html");

/** An image of the fixture's lazy slots: a small SVG with its own colour. */
function lazyImage(index: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#${index.repeat(6).slice(0, 6)}"/></svg>`;
}

/**
 * Serves `__fixtures__/tall-page.html` (25,000 px high, 25 bands, six lazy images) on a free local port, so a
 * headless browser loads its images over HTTP. `stop()` ends the server.
 */
export function serveTallPage(): { url: string; stop: () => void } {
    const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
            const { pathname } = new URL(request.url);
            const image = pathname.match(/^\/img\/(\d)\.svg$/);
            if (image) {
                return new Response(lazyImage(image[1]), { headers: { "content-type": "image/svg+xml" } });
            }

            if (pathname === "/" || pathname === "/tall-page.html") {
                return new Response(Bun.file(FIXTURE), { headers: { "content-type": "text/html; charset=utf-8" } });
            }

            return new Response("not found", { status: 404 });
        },
    });
    return { url: `http://127.0.0.1:${server.port}/tall-page.html`, stop: () => server.stop(true) };
}
