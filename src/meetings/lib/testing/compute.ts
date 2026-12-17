import { sha256Json } from "@genesiscz/utils/hash";
import type { Profile, Scope } from "../compute/contract";
import type { WorkerBinding } from "../compute/local";
import { fitPieceClock } from "../engine/signal/clock";
import { pcmDigest, VerifiedPcm } from "../engine/signal/VerifiedPcm";

export const fixtureProfile: Profile = {
    id: "synthetic-v1",
    kind: "turns",
    implementationHash: sha256Json("fixture"),
    modelHashes: [sha256Json("synthetic")],
};
export const fixtureSelectionProfile: Profile = {
    id: "synthetic-select-v1",
    kind: "select",
    implementationHash: sha256Json("fixture-select"),
    modelHashes: [sha256Json("synthetic-select")],
};
export function fixtureScope(): Scope {
    return { signal: new AbortController().signal, deadlineMs: Date.now() + 10000, onProgress: () => {} };
}
export function fixturePcm(silent = false) {
    return VerifiedPcm.create(new Float32Array(silent ? [0, 0, 0, 0] : [0, 0.2, -0.5, 0.3]), {
        sourceRevision: "1".repeat(64),
        pieceId: "PRIVATE-local-only",
        track: "source-mic",
        channel: 1,
        decodeOrigin: "fixture",
        sampleRate: 16000,
        fromSample: 1000,
        clockMapId: "fixture-clock",
    });
}
export function fixtureWindow() {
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
    if (fit.kind !== "ok") {
        throw new Error(fit.reason);
    }
    const clock = fit.value;
    const pcm = VerifiedPcm.create(samples, {
        ...origin,
        fromSample: 0,
        clockMapId: clock.id,
        track: "source-mic",
        channel: 0,
        decodeOrigin: "fixture",
    });
    return { pcm, clock };
}

export const fixtureWorker: WorkerBinding = {
    profile: fixtureProfile,
    async execute({ body }) {
        if (body.every((b) => b === 0)) {
            return { kind: "silence" };
        }
        return {
            kind: "turns",
            turns: [
                { first: 1, end: 3, group: 0 },
                { first: 2, end: 4, group: 1 },
            ],
            overlap: "observed",
        };
    },
};

export function fixturePrincipal(token: string): import("../compute/exchange").Principal | undefined {
    if (!["owner", "neighbor", "other", "revoked"].includes(token)) {
        return;
    }
    return {
        tenant: token === "neighbor" ? "b" : "a",
        subject: "user",
        project: token === "other" ? "two" : "one",
        grants: token === "revoked" ? [] : ["turns", "select"],
    };
}
