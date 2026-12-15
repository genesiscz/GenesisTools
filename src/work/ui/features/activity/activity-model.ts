/**
 * The pure part of the activity page and the overview's "since you last looked" digest: what each journal line means
 * for the owner (a bucket), who wrote it in a few words, the digest counts and the cursor of the last look.
 */
import type { WorkerStampLike } from "@app/work/ui/components/worker-face";
import { stateFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import type { WorkResults } from "@genesiscz/utils/work/handlers";

export type ChangeRow = WorkResults["changes"]["changes"][number];

/**
 * What a change means for the owner, in the order the digest shows them: what needs a decision first. A state move
 * is the store's kind "moved" with { from, to }; a create says the state it started in.
 */
export const CHANGE_BUCKETS = [
    "fixed",
    "spotted",
    "reopened",
    "commented",
    "done",
    "dropped",
    "created",
    "claimed",
    "released",
    "edited",
    "linked",
    "other",
] as const;

export type ChangeBucket = (typeof CHANGE_BUCKETS)[number];

export interface ChangeBucketFace {
    /** The digest's words after the count: "3 wait for your confirm". */
    label: string;
    /** The words after a count of 1, when they differ ("1 comment"). */
    one?: string;
    /** The store kinds a read of this bucket asks for; the bucket is refined in the browser from there. */
    kinds: string[];
}

export const CHANGE_BUCKET_FACE: Record<ChangeBucket, ChangeBucketFace> = {
    fixed: { label: "fixed, wait for your confirm", kinds: ["moved"] },
    spotted: { label: "newly spotted", kinds: ["created"] },
    reopened: { label: "reopened", kinds: ["moved"] },
    commented: { label: "comments", one: "comment", kinds: ["commented", "comment-edited", "comment-deleted"] },
    done: { label: "finished", kinds: ["moved"] },
    dropped: { label: "dropped", kinds: ["moved"] },
    created: { label: "created", kinds: ["created"] },
    claimed: { label: "claimed", kinds: ["claimed"] },
    released: { label: "released", kinds: ["released"] },
    edited: { label: "edited", kinds: ["edited", "ranked"] },
    linked: { label: "links", one: "link", kinds: ["linked", "unlinked", "pointed", "unpointed"] },
    other: { label: "other changes", kinds: [] },
};

function field(data: unknown, key: string): string | undefined {
    if (data === null || typeof data !== "object") {
        return undefined;
    }

    const value: unknown = Reflect.get(data, key);
    return typeof value === "string" ? value : undefined;
}

/** The bucket of one journal line. */
export function changeBucket(change: Pick<ChangeRow, "kind" | "data">): ChangeBucket {
    switch (change.kind) {
        case "created":
            return field(change.data, "state") === "spotted" ? "spotted" : "created";
        case "moved": {
            const to = field(change.data, "to");

            if (to === "fixed" || to === "reopened" || to === "done" || to === "dropped") {
                return to;
            }

            return to === "active" ? "claimed" : "edited";
        }
        case "claimed":
            return "claimed";
        case "released":
            return "released";
        case "commented":
        case "comment-edited":
        case "comment-deleted":
            return "commented";
        case "edited":
        case "ranked":
            return "edited";
        case "linked":
        case "unlinked":
        case "pointed":
        case "unpointed":
            return "linked";
        default:
            return "other";
    }
}

/**
 * What a state move did, in the words the digest, the activity page and the item's own activity share: "finished
 * it", never the store's "moved". A move these words do not name reads with the states' own labels.
 */
const MOVE_DID: Readonly<Record<string, string>> = {
    done: "finished it",
    dropped: "dropped it",
    fixed: "marked it fixed",
    reopened: "reopened it",
    active: "claimed it",
};

export function moveWords(from: string | undefined, to: string): string {
    if (Object.hasOwn(MOVE_DID, to)) {
        return MOVE_DID[to];
    }

    if (to === "open" && from === "spotted") {
        return "accepted it";
    }

    if (to === "open" && from === "active") {
        return "released it";
    }

    const word = (state: string | undefined): string =>
        state === undefined ? "?" : stateFace(state).label.toLowerCase();
    return `moved it from ${word(from)} to ${word(to)}`;
}

/** The titles a line can name: the item the change points to (a parent, the other end of a link), when the feed knows it. */
export function pointedTitles(change: Pick<ChangeRow, "data" | "toTitle">): Map<string, string> {
    const to = field(change.data, "to") ?? field(Reflect.get(Object(change.data), "set"), "parent");
    return to !== undefined && change.toTitle !== undefined ? new Map([[to, change.toTitle]]) : new Map();
}

/** Who wrote a change, as the shared worker name reads it: the owner at a surface, or a session by its title and id. */
export function changeWho(change: Pick<ChangeRow, "actor" | "surface" | "session">): WorkerStampLike {
    const harness = change.surface ?? "";

    if (change.actor === "owner") {
        return { kind: "owner", harness, sessionId: null, sessionTitle: null, model: null };
    }

    const sessionId = change.session ?? (SESSION_ID.test(change.actor) ? change.actor : null);
    const titled = change.actor !== sessionId && change.actor !== harness;
    return { kind: "agent", harness, sessionId, sessionTitle: titled ? change.actor : null, model: null };
}

/** A bucket named in a URL, or undefined. */
export function parseBucket(value: unknown): ChangeBucket | undefined {
    return CHANGE_BUCKETS.find((bucket) => bucket === value);
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Who wrote a change, as the item detail names a session: "Owner · web", a session title, or "claude-code · 3f4e9da4"
 * for a session that left no title (the harness is the change's surface).
 */
export function changeActorLabel(change: Pick<ChangeRow, "actor" | "surface">): string {
    if (change.actor === "owner") {
        return change.surface !== undefined && change.surface.length > 0 ? `Owner · ${change.surface}` : "Owner";
    }

    if (SESSION_ID.test(change.actor)) {
        const id = change.actor.slice(0, 8);
        return change.surface !== undefined && change.surface.length > 0 ? `${change.surface} · ${id}` : id;
    }

    return change.actor;
}

/** The words after the kind in the store's summary ("created  Fix login" reads "Fix login"). */
export function changeText(change: Pick<ChangeRow, "kind" | "summary">): string {
    const summary = change.summary.trim();
    return summary.startsWith(change.kind) ? summary.slice(change.kind.length).trim() : summary;
}

export interface DigestLine {
    bucket: ChangeBucket;
    /** Journal lines in the bucket. */
    count: number;
    /** Distinct items they touched. */
    items: number;
}

export interface Digest {
    /** Every counted journal line. */
    total: number;
    /** Distinct items the counted lines touched. */
    items: number;
    /** The buckets that have lines, in the order of CHANGE_BUCKETS. */
    lines: DigestLine[];
    /** Lines the owner wrote; not counted, because the owner saw them happen. */
    own: number;
    /** Distinct items the counted lines touched, per project: the same unit as `items`. */
    projects: Record<string, number>;
}

/** The digest of the changes since the last look. The owner's own changes are left out and counted apart. */
export function digestOf(changes: readonly ChangeRow[]): Digest {
    const byBucket = new Map<ChangeBucket, { count: number; items: Set<string> }>();
    const items = new Set<string>();
    const byProject = new Map<string, Set<string>>();
    let own = 0;
    let total = 0;

    for (const change of changes) {
        if (change.actor === "owner") {
            own++;
            continue;
        }

        total++;
        items.add(change.item);
        byProject.set(change.project, (byProject.get(change.project) ?? new Set<string>()).add(change.item));
        const bucket = changeBucket(change);
        const entry = byBucket.get(bucket) ?? { count: 0, items: new Set<string>() };
        entry.count++;
        entry.items.add(change.item);
        byBucket.set(bucket, entry);
    }

    const lines = CHANGE_BUCKETS.flatMap((bucket) => {
        const entry = byBucket.get(bucket);
        return entry === undefined ? [] : [{ bucket, count: entry.count, items: entry.items.size }];
    });

    const projects = Object.fromEntries([...byProject].map(([project, touched]) => [project, touched.size]));
    return { total, items: items.size, lines, own, projects };
}

/** The last look of this browser: the journal seq the owner had seen, and when. */
export interface SeenCursor {
    seq: number;
    ts: string;
}

export const SEEN_KEY = "gt-work-seen:v1";

/** The stored cursor, or undefined when there is none or it does not read. */
export function parseSeen(raw: string | null): SeenCursor | undefined {
    if (raw === null) {
        return undefined;
    }

    try {
        const value: unknown = SafeJSON.parse(raw, { strict: true });

        if (value === null || typeof value !== "object") {
            return undefined;
        }

        const seq: unknown = Reflect.get(value, "seq");
        const ts: unknown = Reflect.get(value, "ts");
        return typeof seq === "number" && Number.isInteger(seq) && seq >= 0 && typeof ts === "string"
            ? { seq, ts }
            : undefined;
    } catch (error) {
        console.debug("[work] unreadable last look", error);
        return undefined;
    }
}

/** With no stored look, the digest covers the last day. */
export const FIRST_LOOK_MS = 24 * 60 * 60 * 1000;
