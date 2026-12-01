import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function snapshotPath(input: { runId: number; startedAt: string; root?: string }): string {
    const month = input.startedAt.slice(0, 7);
    const name = `run-${input.runId}.json.zst`;
    return input.root ? `${input.root}/${month}/${name}` : toolDataDir("bazar", "snapshots", month, name);
}

/** Written before the database apply, so a crash still leaves the proof of what was read. */
export function writeSnapshot(snapshot: RunSnapshot, options: { root?: string } = {}): string {
    const path = snapshotPath({ runId: snapshot.run.id, startedAt: snapshot.run.startedAt, root: options.root });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, compressBytes(toJson(snapshot)));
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

function isRunSnapshot(value: unknown): value is RunSnapshot {
    if (value === null || typeof value !== "object") {
        return false;
    }

    return "schemaVersion" in value && "run" in value && "reads" in value && Array.isArray(value.reads);
}
