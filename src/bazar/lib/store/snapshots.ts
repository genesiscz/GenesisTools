import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Coverage, ReadDepth } from "@app/bazar/lib/pipeline/define";
import type { ReadStatus } from "@app/bazar/lib/pipeline/read";
import { fromJson, toJson } from "@app/bazar/lib/store/json";
import type { RawListing } from "@app/bazar/lib/types";
import { compressBytes, decompressBytes } from "@genesiscz/utils/compress";
import { toolDataDir } from "@genesiscz/utils/storage/root";

export const SNAPSHOT_SCHEMA_VERSION = 1;

export interface SnapshotRead {
    source: string;
    queryKey: string;
    query: unknown;
    route: string;
    depth: ReadDepth;
    status: ReadStatus;
    complete: boolean;
    coverage: Coverage;
    startedAt: string;
    finishedAt: string;
    error: string | null;
    listings: RawListing[];
}

export interface RunSnapshot {
    schemaVersion: number;
    run: { id: number; startedAt: string; trigger: string; profile: string; toolVersion: string };
    reads: SnapshotRead[];
}

/** The default folder of run snapshots; writeSnapshot and applyPrune take another one as root. */
export function snapshotsRoot(): string {
    return toolDataDir("bazar", "snapshots");
}

export function snapshotPath(input: { runId: number; startedAt: string; root?: string }): string {
    const month = input.startedAt.slice(0, 7);
    const name = `run-${input.runId}.json.zst`;
    return input.root ? `${input.root}/${month}/${name}` : toolDataDir("bazar", "snapshots", month, name);
}

/** Written before the database apply, so a crash still leaves the proof of what was read. */
export function writeSnapshot(snapshot: RunSnapshot, options: { root?: string } = {}): string {
    const path = snapshotPath({ runId: snapshot.run.id, startedAt: snapshot.run.startedAt, root: options.root });
    mkdirSync(dirname(path), { recursive: true });
    // Written beside the target and renamed into place, so a crash never leaves a truncated file under a run's name.
    const partial = `${path}.partial-${process.pid}`;
    writeFileSync(partial, compressBytes(toJson(snapshot)));
    renameSync(partial, path);
    return path;
}

export function readSnapshot(path: string): RunSnapshot {
    const bytes = readFileSync(path);
    const text = path.endsWith(".zst") ? new TextDecoder().decode(decompressBytes(bytes)) : bytes.toString("utf8");
    const value = fromJson(text);

    if (!isRunSnapshot(value)) {
        throw new Error(`${path} is not a bazar run snapshot`);
    }

    if (value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
        throw new Error(
            `${path} has snapshot schemaVersion ${value.schemaVersion}; this tool reads ${SNAPSHOT_SCHEMA_VERSION}`
        );
    }

    return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSnapshotListing(value: unknown): boolean {
    return (
        isObject(value) &&
        typeof value.sourceId === "string" &&
        typeof value.url === "string" &&
        typeof value.title === "string" &&
        isObject(value.price) &&
        typeof value.price.kind === "string" &&
        isObject(value.seller) &&
        isObject(value.attributes)
    );
}

function isSnapshotRead(value: unknown): boolean {
    return (
        isObject(value) &&
        typeof value.source === "string" &&
        typeof value.queryKey === "string" &&
        typeof value.route === "string" &&
        typeof value.status === "string" &&
        typeof value.complete === "boolean" &&
        isObject(value.coverage) &&
        Array.isArray(value.listings) &&
        value.listings.every(isSnapshotListing)
    );
}

/** Checks the run, every read and every listing, so a malformed file fails here and never reaches the engine. */
function isRunSnapshot(value: unknown): value is RunSnapshot {
    if (!isObject(value) || typeof value.schemaVersion !== "number") {
        return false;
    }

    // An unknown version gets its own message from readSnapshot; its shape is not this version's to judge.
    if (value.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
        return true;
    }

    const run = value.run;

    return (
        isObject(run) &&
        typeof run.id === "number" &&
        typeof run.startedAt === "string" &&
        typeof run.profile === "string" &&
        Array.isArray(value.reads) &&
        value.reads.every(isSnapshotRead)
    );
}
