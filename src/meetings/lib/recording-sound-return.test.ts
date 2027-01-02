import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { callRecorder } from "@genesiscz/utils/screen-recorder/live";
import { NativeFrameRecorder } from "@genesiscz/utils/screen-recorder/native";
import { Storage } from "@genesiscz/utils/storage/storage";
import { runRecorder } from "./recorder";
import { meetingLiveId, readRecorderState } from "./recorder-shared";
import { endRecording, SOUND_STEP_MS } from "./recording-test-kit";
import { audioRowZeroMs, readAudioRows } from "./sound";

// Apart from recording-manifest.test.ts, because the two together stood at the time limit of one test file.
describe("the continuous sound comes back after the screen pieces took it over", () => {
    /** Records until the continuous sound is back (or `until` says so), and answers the ledger and the journal. */
    async function recordReturn(options: {
        fixture: string;
        preferTap?: boolean;
        during?: (id: string, recorder: { started(count: number): Promise<void> }) => Promise<void>;
        returns?: boolean;
    }) {
        const store = new MeetingStore(
            new Storage(`sound-returns-${options.fixture}-${options.during ? "control" : ""}`)
        );
        const meeting = await store.create(
            { title: "Sound returns", start: new Date().toISOString(), createdBy: "record" },
            { command: "test", change: "fixture" }
        );
        const folder = store.folder(meeting.id);
        class ReturningRecorder extends NativeFrameRecorder {
            sessionStarts = 0;
            #waits: Array<{ count: number; begun: () => void }> = [];

            override startAudioSession(request: Parameters<NativeFrameRecorder["startAudioSession"]>[0]) {
                this.sessionStarts += 1;

                for (const wait of this.#waits) {
                    if (this.sessionStarts >= wait.count) {
                        wait.begun();
                    }
                }

                return super.startAudioSession({ ...request, preferTap: options.preferTap });
            }

            /** Ends when the continuous sound starts for the `count`th time. */
            async started(count: number) {
                if (this.sessionStarts >= count) {
                    return;
                }

                const { promise, resolve } = Promise.withResolvers<void>();
                this.#waits.push({ count, begun: resolve });
                await withTimeout(promise, SOUND_STEP_MS, new Error(`the sound did not start ${count} times`));
            }
        }
        const recorder = new ReturningRecorder({
            axTool: async () => [
                process.execPath,
                join(moduleDir(import.meta), "../../utils/screen-recorder/__fixtures__/fake-ax-tool.ts"),
                options.fixture,
            ],
            launch: (argv) => argv,
        });
        const signalsBefore = process.listeners("SIGTERM");
        const running = runRecorder({
            store,
            meetingId: meeting.id,
            capture: meetingsConfigSchema.parse({ global: { capture: { displays: "main" } } }).global.capture,
            deps: {
                recorder,
                pieceSec: 1,
                // A try that must fail waits its whole proof time, so that one is short.
                soundRetry: {
                    delaysMs: [300],
                    proofMs: options.returns === false ? 1000 : 2500,
                    quietMs: 300,
                    healthyMs: 600_000,
                },
                startOcr: () => undefined,
                toJpeg: async (_png, jpg) => void (await Bun.write(jpg, "jpeg")),
                notify: async () => undefined,
            },
        });
        const id = meetingLiveId(meeting.id);
        const journal = () => {
            const path = join(folder, ".piece", "sound-events.jsonl");
            return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
        };
        const pathIs = async (path: "session" | "pieces", failed?: boolean) => {
            const deadline = Date.now() + SOUND_STEP_MS;
            while (Date.now() < deadline) {
                const sound = readRecorderState(store).state?.sound;
                if (sound?.path === path && (!failed || (sound.path === "pieces" && sound.reason))) {
                    return;
                }
                await Bun.sleep(100);
            }
            throw new Error(`the sound did not reach the ${path}`);
        };
        let changes: Array<Record<string, unknown>> = [];
        let failures: unknown[] = [];
        try {
            await pathIs("pieces", true);
            await options.during?.(id, recorder);
            if (options.returns === false) {
                await recorder.started(3);
            } else {
                await pathIs("session");
                await Bun.sleep(400);
            }
            changes = journal().map((line) => SafeJSON.parse(line, { strict: true }));
        } finally {
            failures = await endRecording({
                running,
                signalsBefore,
                stop: () => callRecorder({ id, method: "stop" }),
            });
        }
        if (failures.length > 0) {
            throw failures[0];
        }
        const files = readAudioRows(folder).map((row) => {
            const from = audioRowZeroMs(row);
            return { ...row, from, to: from + row.durationMs };
        });
        return { folder, recorder, changes, files, saved: store.read(meeting.id) };
    }

    for (const fixture of ["--fixture-sound-returns", "--fixture-sound-returns-late"]) {
        test(`one owner for each moment of both sources: ${fixture}`, async () => {
            const { folder, recorder, changes, files, saved } = await recordReturn({ fixture });
            const handovers = changes.filter((change) => change.kind === "handover");
            expect(handovers.map((change) => change.source)).toEqual(["mic", "system"]);
            // Each source hands over at its own first sample.
            expect(Number(handovers[1]?.atMs)).toBeLessThan(Number(handovers[0]?.atMs));
            expect(recorder.sessionStarts).toBe(fixture.endsWith("-late") ? 3 : 2);
            for (const source of ["mic", "system"] as const) {
                const own = files.filter((row) => row.source === source).sort((a, b) => a.from - b.from);
                const first = own.find((row) => row.kept === "normal")!;
                const pieces = own.filter((row) => row.kept === undefined && row.durationMs > 0);
                expect(pieces.length).toBeGreaterThan(0);
                expect(handovers.find((change) => change.source === source)?.atMs).toBe(first.from);
                // The last piece ends in the millisecond in which the continuous sound starts: none lost, none doubled.
                expect(pieces.at(-1)!.to).toBe(first.from);
                expect(pieces.at(-1)!.lostSpans ?? []).toEqual([]);
                for (const [index, row] of own.entries()) {
                    expect(own[index + 1]?.from ?? Infinity).toBeGreaterThanOrEqual(row.to);
                }
            }
            // The files of a try that failed are nowhere in the ledger or on disk beside it.
            expect(files.every((row) => existsSync(join(folder, row.file)))).toBe(true);
            expect(files.some((row) => row.kept === "salvaged")).toBe(false);
            expect(saved?.recording?.warning).toContain("The continuous sound records again since");
        }, 60_000);
    }

    test("a tap that gives nothing takes over only while the pieces hear nothing either", async () => {
        const quiet = await recordReturn({ fixture: "--fixture-sound-returns-quiet", preferTap: true });
        const system = quiet.files.filter((row) => row.source === "system");
        expect(quiet.changes.filter((change) => change.kind === "handover")).toMatchObject([
            { source: "mic" },
            { source: "system", quiet: true },
        ]);
        // Nothing played after the handover: that is silence, so no sound is called lost there.
        expect(system.at(-1)?.lostSpans ?? []).toEqual([]);

        const deaf = await recordReturn({ fixture: "--fixture-sound-returns-deaf", preferTap: true, returns: false });
        expect(deaf.recorder.sessionStarts).toBeGreaterThanOrEqual(3);
        expect(deaf.changes.some((change) => change.kind === "handover")).toBe(false);
        expect(deaf.files.length).toBeGreaterThan(0);
        expect(deaf.files.every((row) => row.kept === undefined)).toBe(true);
    }, 90_000);

    test("a mute and a pause end a try, and the next one starts with them", async () => {
        const { changes, files } = await recordReturn({
            fixture: "--fixture-sound-returns",
            during: async (id, recorder) => {
                await recorder.started(2);
                await callRecorder({ id, method: "audio.mute", params: { source: "mic", muted: true } });
                await callRecorder({ id, method: "pause" });
                await Bun.sleep(300);
                await callRecorder({ id, method: "resume" });
            },
        });
        const mute = changes.find((change) => change.kind === "mute");
        const handover = changes.find((change) => change.kind === "handover");
        expect(Number(handover?.atMs)).toBeGreaterThan(Number(mute?.atMs));
        expect(files.filter((row) => row.kept === "normal").length).toBeGreaterThan(0);
    }, 60_000);
});
