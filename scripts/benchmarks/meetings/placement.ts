import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { sha256Json } from "@genesiscz/utils/hash";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { profiler } from "@genesiscz/utils/profile";
import { z } from "zod";
import { BoundDiarizer } from "../../../src/meetings/lib/compute/BoundDiarizer";
import { delegatedCompute } from "../../../src/meetings/lib/compute/client";
import { audioJob, digest, encode } from "../../../src/meetings/lib/compute/contract";
import { localCompute } from "../../../src/meetings/lib/compute/local";
import { PendingStore } from "../../../src/meetings/lib/compute/pending";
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
export async function comparePlacement(raw: unknown) {
    const { first } = settings.parse(raw);
    const root = realpathSync(tmpdir());
    if (!env.tools.hasExplicitHome() || !realpathSync(env.tools.getHome()).startsWith(`${root}/`)) {
        throw new Error("Provide an isolated, explicit fixture home below TMPDIR");
    }
    const runs: {
        placement: "pipe" | "local";
        outcome: string;
        documentStatus: string;
        inferenceMs: number;
        documentMs: number;
        bytes: number;
        cpuMicros: number;
        peakRssKiB: number;
    }[] = [];
    const folder = mkdtempSync(join(root, "pending-"));
    const scope = profiler.scope("meetings-suggest");
    const local = localCompute(fixtureWorker);
    const pcm = fixturePcm();
    const principalKey = sha256Json("fixture-owner");
    const pending = new PendingStore(folder);
    let control: Observed | undefined;
    let lastSaved: (() => Promise<void>) | undefined;
    const execute = async (pipe?: ReturnType<typeof openPipe>) => {
        const t = performance.now();
        const cpu = process.cpuUsage();
        const initialBytes = pipe?.bytes ?? 0;
        const { record, store } = await makeCall({ scenario: ordinary });
        const revisionHash = sha256Json(store.read(record.id));
        const params = { intent: crypto.randomUUID(), ref: record.id };
        const compute = pipe
            ? delegatedCompute({
                  profile: fixtureProfile,
                  context: { finishIntent: params.intent, revisionHash, principalKey },
                  pending,
                  exchange: pipe.exchange,
                  authorize: () => "owner",
                  isCurrent: () => revisionHash === sha256Json(store.read(record.id)),
              })
            : local;
        const detector = new BoundDiarizer({ pcm, compute, profile: fixtureProfile });
        const start = performance.now();
        const found = await scope.measureAsync("harness", () =>
            detector.detect({
                pcm,
                lines: [],
                models: { embedding: "absent", segmentation: "absent" },
                timeoutMs: 10000,
            })
        );
        const inferenceMs = performance.now() - start;
        assert.equal(found.kind, "ok");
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
        const done = await finishMeeting(params, { store, onCommit });
        assert.ok(done.committed && done.document);
        const documentMs = performance.now() - t;
        const reopened = new MeetingStore(store.storage);
        const readback = await observeCall({ store: reopened, record: reopened.read(record.id)! });
        const recheck = async () => {
            assert.deepEqual(await finishMeeting(params, { store: reopened, onCommit }), done);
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
    await lastSaved();
    await execute();
    return {
        fixture: "placement-v1",
        first,
        runs,
        childCpuMicros: child ? Number(child.cpuTime.total) : null,
        childPeakRssBytes: child?.maxRSS ?? null,
        rollback: true,
    };
}
