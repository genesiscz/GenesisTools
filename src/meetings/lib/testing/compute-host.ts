import { Database } from "bun:sqlite";
import { writeSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { RpcPeer } from "@genesiscz/utils/rpc/peer";
import { z } from "zod";
import { limits } from "../compute/contract";
import { ComputeExchange } from "../compute/exchange";
import { ComputeHost } from "../compute/jobs";
import { openLedger } from "../compute/ledger";
import { fixturePrincipal, fixtureWorker } from "./compute";

const message = z.strictObject({
    method: z.enum(["PUT", "GET", "DELETE"]),
    pathname: z.string().max(100),
    headers: z.record(z.string(), z.string()),
    body: z.string().max(2560000),
});
if (import.meta.main) {
    using db = new Database(":memory:");
    using host = new ComputeHost({ ledger: openLedger(db), workers: [fixtureWorker] });
    const exchange = new ComputeExchange({
        host,
        secret: crypto.getRandomValues(new Uint8Array(32)),
        authenticate: fixturePrincipal,
    });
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
    peer.close("fixture ended");
}
