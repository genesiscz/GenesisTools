import { Database } from "bun:sqlite";
import { writeSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { RpcPeer } from "@genesiscz/utils/rpc/peer";
import { z } from "zod";
import { encode, fail, limits } from "../compute/contract";
import { ComputeExchange } from "../compute/exchange";
import { ComputeHost } from "../compute/jobs";
import { openLedger } from "../compute/ledger";
import { selectionWorker } from "../compute/selection";
import { fixturePrincipal, fixtureSelectionProfile, fixtureWorker } from "./compute";

const message = z.strictObject({
    method: z.enum(["PUT", "GET", "DELETE"]),
    pathname: z.string().max(100),
    headers: z.record(z.string(), z.string()),
    body: z.string().max(2560000),
});
if (import.meta.main) {
    using db = new Database(":memory:");
    const ownerGrant = new AbortController();
    const selector = selectionWorker({
        profile: fixtureSelectionProfile,
        approved: () => true,
        async open() {
            return {
                id: fixtureSelectionProfile.id,
                async choose({ signal }) {
                    signal.throwIfAborted();
                    return [0];
                },
                dispose() {},
            };
        },
    });
    using host = new ComputeHost({ ledger: openLedger(db), workers: [fixtureWorker, selector] });
    const exchange = new ComputeExchange({
        host,
        secret: crypto.getRandomValues(new Uint8Array(32)),
        authenticate(credential) {
            const principal = fixturePrincipal(credential);
            return principal && credential === "owner" ? { ...principal, revoked: ownerGrant.signal } : principal;
        },
    });
    const checkBudget = () => {
        const usage = process.cpuUsage();
        if (process.memoryUsage.rss() > 512 * 1024 * 1024 || usage.user + usage.system > 30_000_000) {
            throw new RangeError("Synthetic host exceeded its resource budget");
        }
    };
    const watchdog = setInterval(checkBudget, 250);
    watchdog.unref();
    const peer = new RpcPeer({
        label: "synthetic compute",
        invalid: "answer",
        log: logger.scoped("compute-fixture").log,
        dialect: { maxLineBytes: 2600000, errorEvidence: false, inOrder: false },
        write(bytes) {
            let offset = 0;
            while (offset < bytes.length) {
                const count = writeSync(1, bytes, offset);
                if (!count) {
                    throw new Error("Broken output");
                }
                offset += count;
            }
            return bytes.length;
        },
        async handle({ method, params }, { signal }) {
            checkBudget();
            if (method === "revoke-owner" && params === null) {
                ownerGrant.abort();
                return true;
            }
            const m = message.safeParse(params);
            if (!m.success || method !== "exchange") {
                throw new Error("Invalid synthetic request");
            }
            const input = m.data;
            const response = await exchange.handle(
                new Request(`https://compute.invalid${input.pathname}`, {
                    method: input.method,
                    headers: input.headers,
                    body: input.body ? Buffer.from(input.body, "base64") : undefined,
                    signal,
                })
            );
            const content = await response.text();
            checkBudget();
            if (input.headers.authorization === "owner" && ownerGrant.signal.aborted) {
                return {
                    status: 401,
                    media: "application/json",
                    content: new TextDecoder().decode(encode(fail("unauthenticated"))),
                };
            }
            if (Buffer.byteLength(content) > limits.output) {
                throw new Error("Oversized response");
            }
            return { status: response.status, media: response.headers.get("content-type"), content };
        },
    });
    for await (const chunk of Bun.stdin.stream()) {
        peer.receive(chunk);
        if (peer.closed) {
            break;
        }
    }
    clearInterval(watchdog);
    peer.close("fixture ended");
}
