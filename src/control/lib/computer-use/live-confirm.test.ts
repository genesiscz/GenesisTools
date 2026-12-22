import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { JsonLineProcess, type JsonLineTransport } from "@genesiscz/utils/process/json-line-process";
import { RealMachineInTestError } from "../runner";
import { CONFIRM_MAX_MS, type ConfirmRequest, createConfirm, nativeConfirm } from "./live-confirm";

const request: ConfirmRequest = {
    question: "Send this?",
    app: "Mail",
    language: "cs",
    steps: [{ label: "Click Attach", bounds: { x: 10, y: 20, width: 30, height: 40 } }, { label: "Click Send" }],
    timeoutMs: 5000,
};

/** A real child in place of ax-tool: it reads the request line, then runs `script` with the line in `$line`. */
const child = (script: string) =>
    createConfirm(async () => new JsonLineProcess({ command: ["/bin/sh", "-c", `read -r line; ${script}`] }));
const says = (value: Record<string, unknown>) => child(`echo '${SafeJSON.stringify(value)}'`);
const answer = { ok: true, answer: "yes", reason: "user", dropped: [], refused: [] };

describe("live confirm", () => {
    test("passes the person's yes with the steps they took out", async () => {
        expect(await says({ ...answer, dropped: [1] }).ask(request)).toEqual({
            answer: "yes",
            reason: "user",
            dropped: [1],
        });
    });

    test("reports a program that tried to answer", async () => {
        const refused = [{ input: "click", control: "yes", pid: 4213 }];
        expect(await says({ ...answer, answer: "no", reason: "timeout", refused }).ask(request)).toMatchObject({
            answer: "no",
            reason: "timeout",
            refused,
        });
    });

    test("sends the card what it needs, with the wait cut to the transport's limit", async () => {
        const sent: unknown[] = [];
        const transport: JsonLineTransport = {
            request: async ({ input }) => {
                sent.push(input);
                return answer;
            },
            close: () => {},
        };
        await createConfirm(async () => transport).ask({ ...request, timeoutMs: 600_000 });
        expect(sent).toEqual([
            {
                question: "Send this?",
                app: "Mail",
                language: "cs",
                steps: request.steps,
                timeoutMs: CONFIRM_MAX_MS,
            },
        ]);
    });

    test("a yes that the user did not give, or with nothing left to do, is a no", async () => {
        for (const wrong of [{ reason: "timeout" }, { dropped: [0, 1] }]) {
            expect(await says({ ...answer, ...wrong }).ask(request)).toMatchObject({
                answer: "no",
                reason: "cancelled",
            });
        }
    });

    test("a child that dies, talks nonsense or answers in another shape is a no", async () => {
        for (const script of ["exit 7", "echo nonsense", 'echo \'{"answer":"yes"}\'']) {
            const result = await child(script).ask(request);
            expect(result).toMatchObject({ answer: "no", reason: "cancelled", dropped: [] });
            expect(result.error).toBeString();
        }
    });

    test("a card that cannot start is a no without a screen", async () => {
        const broken = createConfirm(async () => {
            throw new Error("Native build unavailable");
        });
        expect(await broken.ask(request)).toMatchObject({ answer: "no", reason: "no_screen" });
    });

    test("a cancelled question ends the card and is a no", async () => {
        const abort = new AbortController();
        const pending = child("exec sleep 30").ask({ ...request, signal: abort.signal });
        setTimeout(() => abort.abort(), 50);
        expect(await pending).toEqual({ answer: "no", reason: "cancelled", dropped: [] });
        expect(await child("exit 0").ask({ ...request, signal: abort.signal })).toMatchObject({ reason: "cancelled" });
    });

    test("the real card never opens in a test", async () => {
        await expect(nativeConfirm.ask(request)).rejects.toBeInstanceOf(RealMachineInTestError);
    });
});
