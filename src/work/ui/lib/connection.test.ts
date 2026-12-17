import { describe, expect, it } from "bun:test";
import { authFor, resolveServerBase, serverOfFile } from "@app/work/ui/lib/connection";

const ORIGIN = "http://127.0.0.1:4100";

function answering(status: number, body: string): typeof fetch {
    const stub = async () => new Response(body, { status });
    return Object.assign(stub, { preconnect: fetch.preconnect });
}

describe("work client connection", () => {
    it("uses this origin when there is no work-client.json", async () => {
        expect(await resolveServerBase({ origin: ORIGIN, fetch: answering(404, "Not found") })).toBe(ORIGIN);
    });

    it("uses the server that work-client.json names", async () => {
        const file = '{ "server": "https://work.example.com/" }';
        expect(await resolveServerBase({ origin: ORIGIN, fetch: answering(200, file) })).toBe(
            "https://work.example.com"
        );
    });

    it("uses this origin when the host answers every path with its page shell", async () => {
        const shell = "<!DOCTYPE html><html><body></body></html>";
        expect(await resolveServerBase({ origin: ORIGIN, fetch: answering(200, shell) })).toBe(ORIGIN);
    });

    it("uses this origin when the file names no address", () => {
        expect(serverOfFile('{ "server": "not an address" }')).toBeNull();
    });

    it("signs in with the cookie only at another server", () => {
        expect(authFor(ORIGIN, ORIGIN)).toEqual({ kind: "none" });
        expect(authFor("https://work.example.com", ORIGIN)).toEqual({ kind: "cookie" });
    });
});
