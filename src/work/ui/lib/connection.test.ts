import { describe, expect, it } from "bun:test";
import { restoreCalls } from "@app/work/ui/features/waits/use-reminded";
import { arrival, authFor, onceUntilFailed, resolveServerBase, serverOfFile } from "@app/work/ui/lib/connection";
import { missedOutside } from "@app/work/ui/lib/live";
import { openWorkFeed } from "@app/work/ui/lib/live-feed";
import { withTimeout } from "@genesiscz/utils/async";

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

    it("uses this origin when a bucket answers 403 for the missing file", async () => {
        expect(await resolveServerBase({ origin: ORIGIN, fetch: answering(403, "AccessDenied") })).toBe(ORIGIN);
    });

    it("throws, never guesses this origin, when the host fails for a while", async () => {
        const down = Object.assign(
            async () => {
                throw new TypeError("fixture network down");
            },
            { preconnect: fetch.preconnect }
        );
        await expect(resolveServerBase({ origin: ORIGIN, fetch: down })).rejects.toThrow("could not be read");
        await expect(resolveServerBase({ origin: ORIGIN, fetch: answering(503, "busy") })).rejects.toThrow("503");
    });

    it("makes a failed promise again on the next call, and shares one that holds", async () => {
        let made = 0;
        const once = onceUntilFailed(async () => {
            made += 1;

            if (made === 1) {
                throw new Error("fixture first try fails");
            }

            return made;
        });

        await expect(once()).rejects.toThrow("fixture first try fails");
        expect(await once()).toBe(2);
        expect(await once()).toBe(2);
        expect(made).toBe(2);
    });

    it("opens the event stream only when the server is known, and at that server", () => {
        const opened: string[] = [];
        const real = globalThis.EventSource;
        class FakeEventSource {
            static readonly OPEN = 1;
            static readonly CLOSED = 2;
            readyState = 0;
            onopen: unknown = null;
            onerror: unknown = null;
            constructor(url: string) {
                opened.push(url);
            }
            addEventListener(): void {}
            close(): void {}
        }
        Object.assign(globalThis, { EventSource: FakeEventSource });
        const base = arrival<string>();

        try {
            const feed = openWorkFeed(() => {}, { whenBase: (run) => base.when(run) });
            expect(opened).toEqual([]);
            base.resolve("https://work.example.com");
            expect(opened).toEqual(["https://work.example.com/api/work/events"]);
            feed.close();
        } finally {
            Object.assign(globalThis, { EventSource: real });
        }
    });

    it("tells a tab that joins which build the server serves, without the old hello's sequence", async () => {
        const realSource = globalThis.EventSource;
        const realLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
        const sources: FakeEventSource[] = [];
        class FakeEventSource extends EventTarget {
            static readonly OPEN = 1;
            static readonly CLOSED = 2;
            readyState = 0;
            onopen: unknown = null;
            onerror: unknown = null;
            constructor() {
                super();
                sources.push(this);
            }
            close(): void {}
        }
        let held = false;
        Object.assign(globalThis, { EventSource: FakeEventSource });
        // The first tab gets the lock and the stream; the next one waits for it, as a follower does.
        Object.defineProperty(navigator, "locks", {
            configurable: true,
            value: {
                request: async (_name: string, _options: unknown, run: () => Promise<void>) => {
                    if (!held) {
                        held = true;
                        await run();
                    }
                },
            },
        });
        const hello = '{"seq":4,"build":"p2"}';

        try {
            const whenBase = (run: (base: string) => void) => {
                run("");
                return () => {};
            };
            const leader = openWorkFeed(() => {}, { whenBase });
            sources[0]?.dispatchEvent(new MessageEvent("hello", { data: hello }));
            const told = Promise.withResolvers<string>();
            const follower = openWorkFeed(
                (message) => {
                    if (message.kind === "build") {
                        told.resolve(message.data);
                    }
                },
                { whenBase }
            );

            expect(await withTimeout(told.promise, 2000, new Error("no build was told"))).toBe(hello);
            follower.close();
            leader.close();
        } finally {
            Object.assign(globalThis, { EventSource: realSource });

            if (realLocks) {
                Object.defineProperty(navigator, "locks", realLocks);
            } else {
                Reflect.deleteProperty(navigator, "locks");
            }
        }
    });

    it("signs in with the cookie only at another server", () => {
        expect(authFor(ORIGIN, ORIGIN)).toEqual({ kind: "none" });
        expect(authFor("https://work.example.com", ORIGIN)).toEqual({ kind: "cookie" });
    });
});

describe("what a tab missed while it was away", () => {
    it("is read again when the count of changes outside the journal differs", () => {
        expect(missedOutside(7, { seq: 3, outside: 8 })).toMatchObject({
            seq: 3,
            subjects: ["watches", "tags", "sprints", "settings"],
        });
        expect(missedOutside(7, { seq: 3, outside: 7 })).toBeNull();
        expect(missedOutside(null, { seq: 3, outside: 7 })).toBeNull();
        expect(missedOutside(7, { seq: 3 })).toBeNull();
    });
});

describe("the calls that take a reminder back or make it again", () => {
    it("name the time that each item must still hold", () => {
        const marks = [
            { ref: "w_a", from: null, to: "T2" },
            { ref: "w_b", from: "T1", to: "T2" },
        ];

        expect(restoreCalls("Alice", marks, "from")).toEqual([
            { who: "Alice", refs: ["w_a"], at: "none", expect: "T2" },
            { who: "Alice", refs: ["w_b"], at: "T1", expect: "T2" },
        ]);
        expect(restoreCalls("Alice", marks, "to")).toEqual([
            { who: "Alice", refs: ["w_a"], at: "T2", expect: "none" },
            { who: "Alice", refs: ["w_b"], at: "T2", expect: "T1" },
        ]);
    });
});
