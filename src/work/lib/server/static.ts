/** The files of a client build, as a work server and this Mac's dashboard answer them. */
import { existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";

/** The file of a client build that names its server; a build without one gets the answer of this server. */
const CLIENT_FILE = "/work-client.json";

export interface StaticFiles {
    dir: string | null;
    publicUrl: string;
    /** Earlier builds: a tab that still runs one loads the rest of its files from there. */
    older?: readonly string[];
}

/** A path of the client build, or null when it leaves the folder or names no file. */
function fileIn(dir: string, pathname: string): string | null {
    let decoded: string;

    try {
        decoded = decodeURIComponent(pathname);
    } catch {
        return null;
    }

    const path = resolve(dir, `.${decoded}`);

    if (path !== dir && !path.startsWith(`${dir}${sep}`)) {
        return null;
    }

    for (const candidate of [path, resolve(path, "index.html")]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return candidate;
        }
    }

    return null;
}

/** The files of a client build: a file, else `index.html` for an address without an extension (a route of the app). */
export function staticAnswer(request: Request, url: URL, ask: StaticFiles): Response {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
    }

    const found = ask.dir === null ? null : fileIn(ask.dir, url.pathname);

    if (found !== null) {
        return new Response(Bun.file(found));
    }

    if (url.pathname === CLIENT_FILE) {
        return new Response(SafeJSON.stringify({ server: ask.publicUrl }, { strict: true }), {
            headers: { "content-type": "application/json", "cache-control": "no-cache" },
        });
    }

    if (extname(url.pathname) === "") {
        const index = ask.dir === null ? null : fileIn(ask.dir, "/index.html");
        return index === null
            ? new Response("Not found", { status: 404 })
            : new Response(Bun.file(index), { headers: { "cache-control": "no-cache" } });
    }

    for (const dir of ask.older ?? []) {
        const kept = fileIn(dir, url.pathname);

        if (kept !== null) {
            return new Response(Bun.file(kept));
        }
    }

    return new Response("Not found", { status: 404 });
}
