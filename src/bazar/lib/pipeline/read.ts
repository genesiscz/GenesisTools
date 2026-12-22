import type { Coverage, ReadDepth } from "@app/bazar/lib/pipeline/define";
import type { RawListing } from "@app/bazar/lib/types";

interface ReadBase {
    source: string;
    queryKey: string;
    route: string;
    depth: ReadDepth;
    coverage: Coverage;
    startedAt: string;
    finishedAt: string;
}

/** Status ok, depth full, every paging guard passed. The only read that says anything about absence. */
export interface CompleteRead extends ReadBase {
    status: "ok";
    complete: true;
    listings: RawListing[];
    /** Refused rows whose id could be read: the absence pass leaves them alone. In memory only, not in a snapshot. */
    refusedIds?: string[];
}

/** A head read, a feed window, or a walk that was cut. Its rows are real. Absence from it means nothing. */
export interface PartialRead extends ReadBase {
    status: "ok" | "partial";
    complete: false;
    listings: RawListing[];
}

export interface FailedRead extends ReadBase {
    status: "blocked" | "schema_changed" | "failed" | "skipped_cooldown";
    complete: false;
    listings: [];
    error: string;
}

export type SourceRead = CompleteRead | PartialRead | FailedRead;
export type ReadStatus = SourceRead["status"];
