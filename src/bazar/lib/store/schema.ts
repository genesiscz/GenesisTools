import type { Generated, Selectable } from "kysely";

/** Kysely table types of bazar.db (design 4.1 plus the grafts). Repos read rows as the Selectable form. */

export type RunTrigger = "manual" | "scheduled" | "skill" | "replay";

export interface RunsTable {
    id: Generated<number>;
    started_at: string;
    /** NULL = crashed or still running: never a baseline, never in a window. */
    finished_at: string | null;
    trigger: string;
    tool_version: string;
    snapshot_path: string | null;
    profile: string;
}

export interface QueriesTable {
    id: Generated<number>;
    source: string;
    query_key: string;
    query_json: string;
    /** The first complete read. Before it, no created event is written. */
    seeded_run_id: number | null;
}

export interface ReadsTable {
    run_id: number;
    query_id: number;
    source: string;
    route: string;
    depth: "head" | "full";
    status: string;
    complete: number;
    total_reported: number | null;
    rows_seen: number;
    requests: number;
    skipped_json: string;
    error: string | null;
    started_at: string;
    finished_at: string;
}

export type ListingState = "active" | "missing" | "gone";

export interface ListingsTable {
    id: Generated<number>;
    source: string;
    source_id: string;
    url: string;
    title: string;
    description: string | null;
    description_complete: number;
    price_kind: string;
    price_czk: number | null;
    availability: string;
    condition: string;
    topped: number;
    locality: string | null;
    zip: string | null;
    image_url: string | null;
    seller_key: string | null;
    seller_kind: string;
    posted_at: string | null;
    bumped_at: string | null;
    attributes_json: string;
    content_hash: string;
    state: ListingState;
    seeded: number;
    first_seen_run: number;
    first_seen_at: string;
    last_seen_run: number;
    last_seen_at: string;
    missing_since_run: number | null;
    absent_reads: number;
    last_probed_at: string | null;
    gone_at: string | null;
    gone_reason: string | null;
    repost_of: number | null;
    /** foldText(title), kept by insertListing and updateObserved; the repost match reads it through an index. */
    title_folded: string | null;
}

export interface ListingQueriesTable {
    listing_id: number;
    query_id: number;
    last_seen_run: number;
}

export interface EventsTable {
    id: Generated<number>;
    run_id: number;
    at: string;
    listing_id: number;
    kind: string;
    /** Set only for reclassified. */
    profile: string;
    old_json: string | null;
    new_json: string | null;
    /** G1: the effective class (of the run's profile) when the event was written. */
    class_at_event: string | null;
    /**
     * '' for run events; 'to:<class>' for a run's reclassified event, so two passes of one run that move a listing on
     * do not collide; 'verdict:<id>' for a verdict-time reclassified event, so two verdicts do not collide.
     */
    dedupe: string;
}

export interface ClassificationsTable {
    listing_id: number;
    profile: string;
    ladder_version: number;
    input_hash: string;
    class: string;
    likely: string | null;
    confidence: number;
    rule_id: string;
    evidence_json: string;
    flags_json: string;
    classified_at: string;
}

export interface VerdictsTable {
    id: Generated<number>;
    listing_id: number;
    profile: string;
    class: string;
    flags_json: string;
    note: string | null;
    /** 'user' or 'agent:<model id>' */
    author: string;
    input_hash: string;
    price_czk_at: number | null;
    at: string;
}

export interface ListingClassView {
    listing_id: number;
    profile: string;
    class: string;
    decided_by: "ladder" | "verdict";
    confidence: number;
    ladder_class: string;
    likely: string | null;
    rule_id: string;
    evidence_json: string;
    flags_json: string;
    input_hash: string;
    ladder_version: number;
    verdict_id: number | null;
    verdict_flags_json: string | null;
    note: string | null;
    author: string | null;
    verdict_stale: number;
}

export interface CursorsTable {
    name: string;
    last_event_id: number;
    updated_at: string;
}

export interface NotificationsTable {
    id: Generated<number>;
    dedupe_key: string;
    profile: string;
    rule_id: string;
    listing_id: number | null;
    event_id: number | null;
    seller_key: string | null;
    root_key: string | null;
    price_czk: number | null;
    title: string;
    message: string;
    open_url: string | null;
    time_sensitive: number;
    reserved_at: string;
    /** NULL after a crash = outcome unknown: never sent again. */
    sent_at: string | null;
    /** 0 = dispatch said no channel took it: retried. */
    delivered: number | null;
    channels_json: string | null;
    attempts: number;
    /** A digest item: the summary row that carried it. The item shares the summary's delivery record and retries. */
    digest_id: number | null;
}

export interface SourceStateTable {
    source: string;
    next_allowed_at: string | null;
    cooldown_until: string | null;
    cooldown_reason: string | null;
    failing_since_run: number | null;
    health_notified_at: string | null;
}

export interface BazarDB {
    runs: RunsTable;
    queries: QueriesTable;
    reads: ReadsTable;
    listings: ListingsTable;
    listing_queries: ListingQueriesTable;
    events: EventsTable;
    classifications: ClassificationsTable;
    verdicts: VerdictsTable;
    listing_class: ListingClassView;
    cursors: CursorsTable;
    notifications: NotificationsTable;
    source_state: SourceStateTable;
}

export type RunRow = Selectable<RunsTable>;
export type QueryRow = Selectable<QueriesTable>;
export type ReadRow = Selectable<ReadsTable>;
export type ListingRow = Selectable<ListingsTable>;
export type EventRow = Selectable<EventsTable>;
export type ClassificationRow = Selectable<ClassificationsTable>;
export type VerdictRow = Selectable<VerdictsTable>;
export type ListingClassRow = Selectable<ListingClassView>;
export type CursorRow = Selectable<CursorsTable>;
export type NotificationRow = Selectable<NotificationsTable>;
export type SourceStateRow = Selectable<SourceStateTable>;
