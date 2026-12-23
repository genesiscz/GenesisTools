import { describe, expect, test } from "bun:test";
import type { LiveTranscriptEvent } from "../types";
import { openAppleStt } from "./apple";

/** Plays the recognizer: `script` runs in a shell, and its output lines are what the real one prints. */
const recognizer = (script: string) => openAppleStt({ command: ["/bin/sh", "-c", script] });

async function heard(session: ReturnType<typeof openAppleStt>) {
    const events: LiveTranscriptEvent[] = [];
    for await (const event of session.events()) {
        events.push(event);
    }
    return events;
}

describe("openAppleStt", () => {
    test("gives the words of a sentence in order, with the pause as a quick guess", async () => {
        const session = recognizer(
            [
                `echo '{"kind":"ready"}'`,
                `echo '{"kind":"start"}'`,
                `echo '{"kind":"partial","text":"scroll","language":"en-US"}'`,
                `echo '{"kind":"pause","text":"scroll down","language":"en-US","confidence":0.8}'`,
                `echo '{"kind":"final","text":"Scroll down.","language":"en-US","confidence":0.9}'`,
            ].join("; ")
        );
        await session.ready;
        const events = await heard(session);
        expect(events.map(({ kind, text, isFinal }) => ({ kind, text, isFinal }))).toEqual([
            { kind: "speech_start", text: "", isFinal: false },
            { kind: "partial", text: "scroll", isFinal: false },
            { kind: "speech_end", text: "scroll down", isFinal: false },
            { kind: "final", text: "Scroll down.", isFinal: true },
        ]);
        expect(events.at(-1)?.endedAtMs).toBeNumber();
    });

    test("gives what the other languages heard", async () => {
        const session = recognizer(
            `echo '{"kind":"ready"}'; echo '{"kind":"pause","text":"kolik safe","others":["Click save."],"language":"cs-CZ"}'`
        );
        expect((await heard(session)).map(({ text, others }) => [text, others])).toEqual([
            ["kolik safe", ["Click save."]],
        ]);
    });

    test("sound that was written before the models are loaded arrives", async () => {
        const session = recognizer(
            `sleep 0.05; echo '{"kind":"ready"}'; bytes=$(wc -c | tr -d ' '); echo "{\\"kind\\":\\"final\\",\\"text\\":\\"$bytes bytes\\",\\"language\\":\\"en-US\\"}"`
        );
        session.write(Buffer.alloc(3200));
        session.end();
        await session.ready;
        expect((await heard(session)).map(({ text }) => text)).toEqual(["3200 bytes"]);
    });

    test("an error of the recognizer refuses the start and ends the events", async () => {
        const session = recognizer(`echo '{"kind":"error","error":"The model for cs-CZ is not on this Mac"}'; sleep 5`);
        await expect(session.ready).rejects.toThrow("not on this Mac");
        expect((await heard(session)).map(({ kind, error }) => ({ kind, error }))).toEqual([
            { kind: "error", error: "The model for cs-CZ is not on this Mac" },
        ]);
        await session.close();
    });

    test("a recognizer that is never ready is given up on", async () => {
        const session = openAppleStt({ command: ["/bin/sh", "-c", "exec sleep 5"], readyTimeoutMs: 50 });
        await expect(session.ready).rejects.toThrow("not ready after");
        expect((await heard(session)).map(({ kind }) => kind)).toEqual(["error"]);
    });

    test("a recognizer that is killed or fails after it was ready ends the events with an error", async () => {
        for (const [end, told] of [
            ["kill -9 $$", "SIGKILL"],
            ["exit 3", "code 3"],
        ]) {
            const session = recognizer(`echo '{"kind":"ready"}'; ${end}`);
            await session.ready;
            const events = await heard(session);
            expect(events.map(({ kind }) => kind)).toEqual(["error"]);
            expect(events[0].error).toContain(told);
        }
    });

    test("a recognizer that says nothing more after the sound ended is given up on", async () => {
        const session = openAppleStt({
            command: [
                "/bin/sh",
                "-c",
                `echo '{"kind":"ready"}'; cat >/dev/null; echo '{"kind":"final","text":"stop","language":"en-US"}'; exec sleep 3`,
            ],
            endTimeoutMs: 300,
        });
        await session.ready;
        session.end();
        const events = await heard(session);
        expect(events.map(({ kind }) => kind)).toEqual(["final", "error"]);
        expect(events.at(-1)?.error).toContain("did not finish");
    });

    test("a recognizer that talks on and on after the sound ended is given up on", async () => {
        const partial = '{"kind":"partial","text":"and","language":"en-US"}';
        const session = openAppleStt({
            command: [
                "/bin/sh",
                "-c",
                `echo '{"kind":"ready"}'; cat >/dev/null; while :; do echo '${partial}'; sleep 0.02; done`,
            ],
            finishTimeoutMs: 300,
        });
        await session.ready;
        session.end();
        const events = await heard(session);
        expect(events.at(-1)?.error).toContain("did not finish within 0.3 s");
    });

    test("a recognizer that ends, does not exist or is closed never leaves the caller waiting", async () => {
        await expect(recognizer("exit 3").ready).rejects.toThrow("ended");
        await expect(openAppleStt({ command: ["/nonexistent/ax-tool"] }).ready).rejects.toThrow("ENOENT");
        const session = recognizer(`echo '{"kind":"ready"}'; sleep 5`);
        await session.ready;
        const events = heard(session);
        await session.close();
        expect(await events).toEqual([]);
    });
});
