import { describe, expect, spyOn, test } from "bun:test";
import * as octokit from "@genesiscz/utils/github/octokit";
import { out } from "@genesiscz/utils/logger";
import { createCodeSearchCommand } from "./code-search";
import { getCommand } from "./get";

/** The order of the last stderr flush and the exit: a queued stderr line is lost by an exit before the flush. */
async function exitOrder(run: () => Promise<unknown>): Promise<string[]> {
    const calls: string[] = [];
    const flushing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Stays pending until released: an exit before that means the caller did not await the flush.
    const flush = spyOn(out, "flush").mockImplementation(() => {
        calls.push("flush");
        flushing.resolve();
        return release.promise;
    });
    const exit = spyOn(process, "exit").mockImplementation(() => {
        calls.push("exit");
        throw new Error("exit");
    });

    try {
        // Not `expect(...).rejects`: bun waits inside that call, so the release below would never run.
        const exited = run().catch((error: unknown) => error);
        await flushing.promise;
        expect(calls).toEqual(["flush"]);
        release.resolve();
        expect(await exited).toEqual(new Error("exit"));
    } finally {
        exit.mockRestore();
        flush.mockRestore();
    }

    return calls;
}

describe("usage tips before an exit", () => {
    test("code search flushes its tips", async () => {
        const client = spyOn(octokit, "getOctokit").mockImplementation(() => {
            throw new Error("at least one search term");
        });

        try {
            expect(await exitOrder(() => createCodeSearchCommand().parseAsync(["x"], { from: "user" }))).toEqual([
                "flush",
                "exit",
            ]);
        } finally {
            client.mockRestore();
        }
    });

    test("get flushes the supported URL formats", async () => {
        expect(await exitOrder(() => getCommand("not a url", {}))).toEqual(["flush", "exit"]);
    });
});
