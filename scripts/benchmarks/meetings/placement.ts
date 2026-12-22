import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { removeRecursive } from "@genesiscz/utils/fs/remove";
import { sha256Json } from "@genesiscz/utils/hash";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { profiler } from "@genesiscz/utils/profile";
import { z } from "zod";
import { BoundDiarizer } from "../../../src/meetings/lib/compute/BoundDiarizer";
import { delegatedCompute } from "../../../src/meetings/lib/compute/client";
import { audioJob, digest, encode } from "../../../src/meetings/lib/compute/contract";
import { localCompute } from "../../../src/meetings/lib/compute/local";
import { PendingStore } from "../../../src/meetings/lib/compute/pending";
import { DetectedRoute } from "../../../src/meetings/lib/engine/diarization/DetectedRoute";
import { RecordingEvidence } from "../../../src/meetings/lib/engine/diarization/RecordingEvidence";
import { fitPieceClock } from "../../../src/meetings/lib/engine/signal/clock";
import { pcmDigest, VerifiedPcm } from "../../../src/meetings/lib/engine/signal/VerifiedPcm";
import { finishMeeting } from "../../../src/meetings/lib/finish";
import { observeCall } from "../../../src/meetings/lib/testing/behavior-driver";
import { fixturePcm, fixtureProfile, fixtureScope, fixtureWorker } from "../../../src/meetings/lib/testing/compute";
import { openPipe } from "../../../src/meetings/lib/testing/compute-pipe";
import { makeCall, ordinary } from "../../../src/meetings/lib/testing/scenarios";

interface Observed {
    outcome: string;
    owners: (string | null)[];
    rows: string[];
    writes: number;
    foreign: boolean;
    document: string;
    protectedState: string;
}
export function checkPlacement(control: Observed, observed: Observed) {
    return (Object.keys(control) as (keyof Observed)[]).filter((key) => !Bun.deepEquals(control[key], observed[key]));
}

const settings = z.strictObject({ fixture: z.literal("placement-v1"), first: z.enum(["local", "pipe"]) });
export async function comparePlacement(raw: unknown, { platform = process.platform } = {}) {
    // Refused before any fixture exists: the pipe host runs in the macOS sandbox.
    if (platform !== "darwin") {
        throw new Error("The placement benchmark needs macOS");
    }
    const { first } = settings.parse(raw);
    const root = realpathSync(tmpdir());
    if (!env.tools.hasExplicitHome() || !realpathSync(env.tools.getHome()).startsWith(`${root}/`)) {
        throw new Error("Provide an isolated, explicit fixture home below TMPDIR");
    }
    const runs: {
        placement: "pipe" | "local";
        outcome: string;
        documentStatus: string;
        elapsedMs: number;
        inferenceMs: number;
        documentMs: number;
        bytes: number;
        cpuMicros: number;
        peakRssKiB: number;
    }[] = [];
    const folder = mkdtempSync(join(root, "pending-"));
    const scope = profiler.scope("meetings-suggest");
    const local = localCompute({ worker: fixtureWorker });
    // The fixture owns the whole first ten-second line. The four-frame transport
    // tests alone cannot establish that an inference changes the published notes.
    const samples = new Float32Array(160000);
    samples.set(fixturePcm().copySamples());
    const origin = {
        sourceRevision: pcmDigest(samples),
        pieceId: "part-0",
        presentationId: "part-0",
        sampleRate: 16000,
    };
    const fit = fitPieceClock("fixed-offset", {
        ...origin,
        source: "source",
        maxErrorSec: 0,
        markers: [0, 5, 10].map((transcriptSec) => ({ transcriptSec, sample: transcriptSec * origin.sampleRate })),
    });
    assert.ok(fit.kind === "ok");
    const clock = fit.value;
    const pcm = VerifiedPcm.create(samples, {
        ...origin,
        fromSample: 0,
        clockMapId: clock.id,
        track: "source-mic",
        channel: 0,
        decodeOrigin: "fixture",
    });
    const principalKey = sha256Json("fixture-owner");
    using _folder = { [Symbol.dispose]: () => removeRecursive(folder) };
    const pending = new PendingStore(folder);
    let control: Observed | undefined;
    let lastSaved: (() => Promise<void>) | undefined;
    const execute = async (pipe?: ReturnType<typeof openPipe>) => {
        const startedAt = performance.now();
        const cpu = process.cpuUsage();
        const initialBytes = pipe?.bytes ?? 0;
        const { record, store, meeting } = await makeCall({ scenario: ordinary });
        const cleanup: string[] = [];
        const revisionHash = sha256Json(store.read(record.id));
        const params = { intent: crypto.randomUUID(), ref: record.id };
        const compute = pipe
            ? delegatedCompute({
                  profile: fixtureProfile,
                  context: { finishIntent: params.intent, revisionHash, principalKey },
                  pending,
                  onCleanup: (result) => cleanup.push(result),
                  exchange: pipe.exchange,
                  authorize: () => "owner",
                  isCurrent: () => revisionHash === sha256Json(store.read(record.id)),
              })
            : local;
        const detector = new BoundDiarizer({ pcm, compute, profile: fixtureProfile });
        const start = performance.now();
        const route = await scope.measureAsync("harness", () =>
            DetectedRoute.detect(detector, {
                pcm,
                lines: [],
                models: { embedding: "absent", segmentation: "absent" },
                timeoutMs: 10000,
            })
        );
        const inferenceMs = performance.now() - start;
        if (pipe) {
            assert.deepEqual(cleanup, ["confirmed"]);
        }
        const found = route.result;
        const speakerEvidence = RecordingEvidence.bind({
            record,
            meeting,
            pcm,
            clock,
            route,
            model: sha256Json(fixtureProfile),
        });
        const silence = await compute.run(audioJob(fixturePcm(true), fixtureProfile.id), fixtureScope());
        assert.ok("output" in silence && silence.output.kind === "silence");
        const cancelled = await compute.run(audioJob(pcm, fixtureProfile.id), {
            ...fixtureScope(),
            signal: AbortSignal.abort(),
        });
        assert.ok("fault" in cancelled && cancelled.fault === "cancelled");
        let foreign = false;
        if (pipe) {
            const job = audioJob(pcm, fixtureProfile.id);
            const url = `https://compute.invalid/v1/jobs/${job.submission.intent}`;
            const created = await pipe.exchange(
                new Request(url, {
                    method: "PUT",
                    headers: { authorization: "owner", "content-type": "application/json" },
                    body: encode(job.submission),
                })
            );
            assert.equal(created.status, 201);
            foreign =
                (await pipe.exchange(new Request(url, { headers: { authorization: "neighbor" } }))).status !== 404;
            await pipe.exchange(new Request(url, { method: "DELETE", headers: { authorization: "owner" } }));
        }
        let writes = 0;
        const onCommit = () => {
            writes++;
        };
        const documentStart = performance.now();
        const done = await finishMeeting(params, { store, onCommit, speakerEvidence });
        assert.ok(done.committed && done.document);
        const documentMs = performance.now() - documentStart;
        assert.match(readFileSync(done.document.path, "utf8"), /Multiple speaker groups/);
        const changedInput = await finishMeeting(params, { store });
        assert.equal(changedInput.status, "conflict");
        const reopened = new MeetingStore(store.storage);
        const readback = await observeCall({ store: reopened, record: reopened.read(record.id)! });
        const recheck = async () => {
            assert.deepEqual(await finishMeeting(params, { store: reopened, onCommit, speakerEvidence }), done);
            assert.equal(writes, 1);
        };
        await recheck();
        if (pipe) {
            lastSaved = recheck;
        }
        const observed: Observed = {
            outcome: sha256Json(found),
            owners: readback.lines.map((l) => l.name),
            rows: readback.lines.map((l) => l.text),
            writes,
            foreign,
            document: digest(readFileSync(done.document.path)),
            protectedState: sha256Json([
                readback.library,
                readback.samples,
                readback.receipts,
                readback.questions,
                readback.items,
                done.status,
                done.reasons,
            ]),
        };
        assert.equal(observed.document, done.document.digest);
        assert.ok(!foreign);
        control ??= observed;
        assert.deepEqual(checkPlacement(control, observed), []);
        const used = process.cpuUsage(cpu);
        runs.push({
            elapsedMs: performance.now() - startedAt,
            placement: pipe ? "pipe" : "local",
            outcome: sha256Json(observed),
            documentStatus: done.status,
            inferenceMs,
            documentMs,
            bytes: (pipe?.bytes ?? 0) - initialBytes,
            cpuMicros: used.system + used.user,
            peakRssKiB: process.resourceUsage().maxRSS,
        });
    };
    // Negative control. The same source without the conflicting second group
    // must not produce that sentence.
    const original = await makeCall({ scenario: ordinary });
    const single = await DetectedRoute.detect(
        {
            id: "portable",
            needsProjection: true,
            async detect() {
                return {
                    kind: "ok",
                    pcmDigest: pcm.address.pcmDigest,
                    overlap: "unknown",
                    turns: [{ fromSample: 1, toSample: 4, group: "0" }],
                };
            },
        },
        { pcm, lines: [], models: { embedding: "absent", segmentation: "absent" }, timeoutMs: 10000 }
    );
    const singleEvidence = RecordingEvidence.bind({
        ...original,
        pcm,
        clock,
        route: single,
        model: sha256Json(fixtureProfile),
    });
    const baseline = await finishMeeting(
        { ref: original.record.id, intent: crypto.randomUUID() },
        { store: original.store, speakerEvidence: singleEvidence }
    );
    assert.ok(baseline.document);
    assert.doesNotMatch(readFileSync(baseline.document.path, "utf8"), /Multiple speaker groups/);
    const pipe = openPipe();
    try {
        if (first === "local") {
            await execute();
            await execute(pipe);
        } else {
            await execute(pipe);
            await execute();
        }
        await execute(pipe);
    } finally {
        await pipe[Symbol.asyncDispose]();
    }
    const child = pipe.usage();
    assert.ok(lastSaved);
    // Roll back to local placement: the pipe is gone and the run's pending state goes too, checked before the claim.
    removeRecursive(folder);
    const rollback = !existsSync(folder);
    assert.ok(rollback, "the pending state of the run is still there");
    await lastSaved();
    await execute();
    return {
        fixture: "placement-v1",
        first,
        runs,
        childCpuMicros: child ? Number(child.cpuTime.total) : null,
        childPeakRssBytes: child?.maxRSS ?? null,
        publicationControl: true,
        rollback,
    };
}
