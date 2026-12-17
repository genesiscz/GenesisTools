import { sha256Json } from "@genesiscz/utils/hash";
import type { Profile, Scope } from "../compute/contract";
import type { WorkerBinding } from "../compute/local";
import { VerifiedPcm } from "../engine/signal/VerifiedPcm";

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
