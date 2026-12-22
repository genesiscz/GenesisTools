/** Seconds from the start of one audio file. `end` is exclusive. */
export interface Span {
    readonly start: number;
    readonly end: number;
}

/** One stretch of one speaker. `speaker` is a label local to its file and its source (reference or hypothesis). */
export interface SpeakerTurn extends Span {
    readonly speaker: string;
}

export type CorpusSplit = "dev" | "test";

export interface CorpusItem {
    /** The recording id of the corpus, for example "ES2004a". */
    readonly id: string;
    /** Absolute path of a file the meetings decoder reads. */
    readonly audio: string;
    readonly reference: readonly SpeakerTurn[];
    /** The scored regions (UEM). Absent means the whole file. */
    readonly scored?: readonly Span[];
    /** Distinct speakers in `reference`. */
    readonly speakers: number;
    readonly split: CorpusSplit;
    /** The roster bound production would pass for this item. AMI gives none; an own meeting gives its seats plus one. */
    readonly bounds?: { readonly maxVoices: number };
}

/** A labelled public corpus. A new corpus is one file that exports one of these and one row in the corpus table. */
export interface Corpus {
    readonly id: string;
    readonly licence: string;
    readonly source: string;
    /** Downloads what is missing and never deletes. Refuses when the free disk would fall under `minFreeBytes`. */
    prepare(options: {
        split: CorpusSplit;
        limit?: number;
        minFreeBytes: number;
        signal?: AbortSignal;
    }): Promise<{ addedBytes: number; items: number }>;
    items(split: CorpusSplit): Promise<readonly CorpusItem[]>;
}

export interface DerOptions {
    /** Seconds ignored on each side of a reference boundary. The published AMI numbers use 0. */
    readonly collar: number;
    /** True leaves reference regions with two or more speakers out of the score. The published AMI numbers use false. */
    readonly skipOverlap: boolean;
    readonly scored?: readonly Span[];
}

/** All durations are seconds of scored reference speaker time, as md-eval counts them. */
export interface DerScore {
    readonly total: number;
    readonly missed: number;
    readonly falseAlarm: number;
    readonly confusion: number;
    /** (missed + falseAlarm + confusion) / total. */
    readonly der: number;
    /** Hypothesis label to reference label, the one-to-one mapping with the most shared time. */
    readonly mapping: Readonly<Record<string, string>>;
    readonly referenceSpeakers: number;
    readonly hypothesisSpeakers: number;
}

export interface Hypothesis {
    readonly item: string;
    /** A diarizer id of the engine registry, or the name of an outside tool. */
    readonly diarizer: string;
    readonly turns: readonly SpeakerTurn[];
    readonly wallMs: number;
    readonly cpuMs?: number;
    readonly peakRssMiB?: number;
    /** Present when the diarizer refused or failed. Such an item counts as all missed. */
    readonly failed?: string;
}

export interface BenchRow extends DerScore {
    readonly item: string;
    readonly audioSec: number;
    readonly wallMs: number;
    readonly failed?: string;
}

export interface BenchReport {
    readonly corpus: string;
    readonly split: CorpusSplit;
    readonly diarizer: string;
    readonly options: DerOptions;
    /** The diarizer's own settings, as it reports them. */
    readonly settings: Readonly<Record<string, unknown>>;
    readonly commit: string;
    readonly ranAt: string;
    readonly rows: readonly BenchRow[];
    /** Summed over the rows, never a mean of the per-file rates. */
    readonly pooled: Pick<DerScore, "total" | "missed" | "falseAlarm" | "confusion" | "der">;
    readonly speakerCount: { readonly exact: number; readonly meanAbsError: number; readonly items: number };
}

/** Where a truth row came from. A later source never overwrites an earlier one: two ear answers that differ are a conflict. */
export type TruthSource = "record" | "listening" | "page";

/** One transcript line of one local meeting with the person a human named. Holds real names: local files only. */
export interface LineTruth {
    readonly meeting: string;
    readonly line: number;
    readonly fromSec: number;
    readonly toSec: number;
    readonly person: string;
    readonly source: TruthSource;
    /** The file the row was read from. */
    readonly origin: string;
    readonly decidedAt?: string;
    readonly side?: "room" | "call" | "unknown";
    /** A `record` row: the one act of a person that named the line (`TruthLine.answer`). Absent in older ledgers. */
    readonly answer?: string;
    /** A `record` row: how many lines that act named. */
    readonly answerLines?: number;
}

/**
 * How a person came to name a line. `ear`: they heard this line on a listening page. `record`: a decision of the
 * meeting record, where one answer can name many lines, so the person did not hear each of them.
 */
export type TruthKind = "ear" | "record";

/** The person of one truth line. `strong`: heard by ear, or a record answer that named this line alone. */
export interface PersonTruth {
    readonly person: string;
    readonly kind: TruthKind;
    readonly strong: boolean;
}

export interface TruthConflict {
    readonly meeting: string;
    readonly line: number;
    readonly rows: readonly LineTruth[];
}

export interface TruthLedger {
    readonly version: 1;
    readonly builtAt: string;
    readonly lines: readonly LineTruth[];
    readonly conflicts: readonly TruthConflict[];
    /** Records of one source meeting, and the one whose truth was kept. */
    readonly duplicates: ReadonlyArray<{ readonly kept: string; readonly others: readonly string[] }>;
}

/** Grouping quality on the truth lines of one meeting side. Pairs are pairs of truth lines. */
export interface LineScore {
    readonly meeting: string;
    /** The part of the truth the lines belong to (`TRUTH_PARTS` of `ledger.ts`). */
    readonly truth: string;
    readonly diarizer: string;
    readonly lines: number;
    readonly people: number;
    readonly groups: number;
    readonly pairPrecision: number;
    readonly pairRecall: number;
    readonly pairF1: number;
    /** Lines no group covers for more than half of their time. */
    readonly uncovered: number;
    /** Lines scored on the recorder's segments; the others are scored on their whole span. */
    readonly onSegments: number;
}
