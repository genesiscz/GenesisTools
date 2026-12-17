import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { connectChildStdio } from "@genesiscz/utils/rpc/child-stdio";
import { z } from "zod";
import { encode, limits } from "../compute/contract";
import { boundedBody } from "../compute/exchange";

const reply = z.strictObject({
    status: z.number().int().min(200).max(599),
    media: z.string().max(96),
    content: z.string().max(limits.output),
});
function fixtureCommand() {
    const root = realpathSync(resolve(import.meta.dir, "../../../.."));
    const launch = [process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "compute-host.ts")];
    if (process.platform !== "darwin") {
        return launch;
    }
    const quote = (file: string) => SafeJSON.stringify(realpathSync(file));
    const policy = `(version 1) (allow default) (deny network*) (deny process-fork) (deny file-write*)
(allow file-write* (literal "/dev/null")) (deny file-read-data)
(allow file-read-data (vnode-type DIRECTORY) (subpath "/usr") (subpath "/System") (subpath "/Library")
(subpath "/dev") (subpath "/private/etc") (literal ${quote(process.execPath)})
(subpath ${quote(join(root, "src"))}) (subpath ${quote(join(root, "node_modules"))})
(literal ${quote(join(root, "tsconfig.json"))}) (literal ${quote(join(root, "package.json"))}))`;
    return ["/usr/bin/sandbox-exec", "-p", policy, ...launch];
}

/** Private fixture only. No listener and no inherited environment or app state. */
export function openPipe() {
    const child = Bun.spawn(fixtureCommand(), {
        cwd: import.meta.dir,
        env: { HOME: "/var/empty", TMPDIR: "/var/empty", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
    });
    const { peer, ended } = connectChildStdio({
        child,
        label: "fixture",
        invalid: "ignore",
        log: logger.scoped("compute-fixture").log,
        dialect: { maxLineBytes: 200000, errorEvidence: false },
        handle: async () => null,
    });
    let bytes = 0;
    return {
        get bytes() {
            return bytes;
        },
        async exchange(request: Request) {
            const u = new URL(request.url);
            if (u.origin !== "https://compute.invalid" || u.search || u.hash) {
                throw new Error("Private exchange only");
            }
            const data = request.body ? await boundedBody(request, limits.audio, request.signal) : undefined;
            const input = {
                method: request.method,
                pathname: u.pathname,
                headers: Object.fromEntries(request.headers),
                body: data ? Buffer.from(data).toString("base64") : "",
            };
            data?.fill(0);
            bytes += encode(input).length;
            const r = reply.parse(await peer.request("exchange", input, { signal: request.signal, timeoutMs: 12000 }));
            bytes += encode(r).length;
            return new Response(r.content, {
                status: r.status,
                headers: { "content-type": r.media, "cache-control": "no-store" },
            });
        },
        usage: () => child.resourceUsage(),
        async [Symbol.asyncDispose]() {
            peer.close("fixture complete");
            try {
                await child.stdin.end();
                await withTimeout(ended, 2000);
            } finally {
                if (child.exitCode === null && child.signalCode === null) {
                    child.kill("SIGKILL");
                }
                await withTimeout(child.exited, 2000);
            }
        },
    };
}
