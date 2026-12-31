/**
 * Who hears about a change (P8 decision 3). `resolveNotify` asks the layers in order (the defaults, the machine file,
 * the repository section, the project, the hub, then the widget) and the strongest layer that names
 * a level decides; each answer keeps the layer trail, as the write rules do. The consumer reads the journal after its
 * own cursor and hands each line at the level `inbox` or `banner` to a port; `list` means "shows in the tree only".
 *
 * The kinds that reach the widget inbox today (decisions, forms, answers, session to-do items) do not pass through
 * here: they keep their own path, so nothing that shows today stops showing (list 2 of the detail file).
 */
import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { actorLabel, changeSummary } from "./changes";
import { MENTION_KEY_PREFIX, mentionsOf, OWNER_NAMES } from "./mentions";
import type { Change } from "./model/change";
import { identityOf } from "./model/identity";
import type { Item } from "./model/item";
import type {
    DeliveredPayload,
    MovedPayload,
    PairedPayload,
    RemindedPayload,
    TriggeredPayload,
} from "./model/payloads";
import { type ItemType, SEVERITIES, type Severity } from "./model/vocab";
import { NOTICES_KEY, type NoticeSwitches, type OwnerNotice, parseNotices } from "./notices";
import { holdBanner, sourceOf, tellHeld } from "./notify-hold";
import type { NotifyAction, NotifyLevel, NotifyRule, NotifySurface, ProjectRules } from "./rules/config";
import { type LoadProjectRules, loadRulesForItems } from "./rules/load";
import type { NotifyLayer, NotifyLayerInput } from "./rules/resolve";
import { selectChangesAfter, selectItem } from "./store/rows";
import { ancestorsOf } from "./tree";
import { reminderRuleOf } from "./triggers/reminders";
import { uiGet } from "./ui-state";
import { OWNER_WATCHER } from "./watch";

export { NOTIFY_SURFACES, type NotifySurface } from "./rules/config";
export type { NotifyLayer } from "./rules/resolve";

export interface NotifyQuestion {
    type: ItemType;
    action: NotifyAction;
    severity?: Severity;
    /** The item says the defect is in production (`spot --production`). */
    production?: boolean;
}

export interface ResolvedNotify {
    level: NotifyLevel;
    from: NotifyLayer;
    layers: { layer: NotifyLayer; value?: NotifyLevel }[];
}

function rank(severity: Severity | undefined): number {
    return severity === undefined ? Number.POSITIVE_INFINITY : SEVERITIES.indexOf(severity);
}

/**
 * The defaults of decision 3: two new kinds are one inbox line; every other new kind shows in the tree only. An item
 * that waits for the owner's confirm is an inbox line too, because nothing else closes it.
 */
export function defaultNotify(q: NotifyQuestion): NotifyLevel {
    if (q.action === "fixed" || q.action === "triggered" || q.action === "due" || q.action === "wait-nudge") {
        return "inbox";
    }

    if (q.action === "reopen-undelivered" && rank(q.severity) <= rank("high")) {
        return "inbox";
    }

    if (q.action === "urgent") {
        return "banner";
    }

    if (q.action === "spotted" && q.type === "bug" && q.production === true) {
        return "inbox";
    }

    return "list";
}

function levelOf(rule: NotifyRule | undefined, q: NotifyQuestion): NotifyLevel | undefined {
    if (rule === undefined) {
        return undefined;
    }

    if (typeof rule === "string") {
        return rule;
    }

    // A rule with a severity floor applies from that severity up; below it the weaker layer decides.
    return rank(q.severity) <= rank(rule.minSeverity) ? rule.level : undefined;
}

function ruleOf(rules: ProjectRules | undefined, q: NotifyQuestion): NotifyRule | undefined {
    return rules?.notify?.[q.type]?.[q.action] ?? rules?.notify?.["*"]?.[q.action];
}

export function resolveNotify(
    layers: readonly NotifyLayerInput[],
    q: NotifyQuestion,
    surface?: { id: NotifySurface; rules: ProjectRules }
): ResolvedNotify {
    const base = defaultNotify(q);
    const trail: ResolvedNotify["layers"] = [{ layer: "default", value: base }];
    let level = base;
    let from: NotifyLayer = "default";
    const all: NotifyLayerInput[] = [
        ...layers.filter((l) => l.layer !== "default"),
        ...(surface !== undefined ? [{ layer: `surface.${surface.id}` as const, rules: surface.rules }] : []),
    ];

    for (const { layer, rules } of all) {
        const value = levelOf(ruleOf(rules, q), q);
        trail.push({ layer, ...(value !== undefined ? { value } : {}) });

        if (value !== undefined) {
            level = value;
            from = layer;
        }
    }

    return { level, from, layers: trail };
}

/** The notify action a journal change stands for; null for a change nobody is told about. */
export function notifyActionOf(change: Change): NotifyAction | null {
    switch (change.kind) {
        case "created": {
            const made = change.payload as { state?: string; severity?: Severity };

            if (made.state !== "spotted") {
                return null;
            }

            return made.severity === "critical" && !identityOf(change.actor).ownerKind ? "urgent" : "spotted";
        }
        case "moved": {
            const moved = change.payload as MovedPayload;

            if (moved.reconcile === true) {
                return null;
            }

            if (moved.from === "spotted" && moved.to === "open") {
                return "accepted";
            }

            return moved.to === "fixed"
                ? "fixed"
                : moved.to === "done"
                  ? "finished"
                  : moved.to === "dropped"
                    ? "dropped"
                    : moved.to === "reopened"
                      ? "reopened"
                      : moved.to === "active"
                        ? "claimed"
                        : null;
        }
        case "delivered": {
            // A mention that found nobody alive stays on the comment; only a reopen nobody took is news.
            const delivered = change.payload as DeliveredPayload;
            return delivered.receipt.outcome === "nobody-alive" && !delivered.key.startsWith(MENTION_KEY_PREFIX)
                ? "reopen-undelivered"
                : null;
        }
        case "commented":
            return "commented";
        case "triggered":
            return "triggered";
        case "reminded":
            return reminderRuleOf((change.payload as RemindedPayload).reminder)?.action ?? null;
        case "paired": {
            const state = (change.payload as PairedPayload).pairing.state;
            return state === "held" ? "sync-held" : state === "failed" ? "sync-failed" : null;
        }
        default:
            return null;
    }
}

export interface NotifyLine {
    item: string;
    project: string;
    type: ItemType;
    /** A rule's action, or the owner's own notice (a watched item changed, a comment named the owner). */
    action: NotifyAction | OwnerNotice | "held" | "held-many";
    level: NotifyLevel;
    title: string;
    text: string;
    /** Where the item came from, when it came from outside: a banner gets a button that opens it. */
    source?: { label: string; link: string };
    /** The session that made the change, so the inbox groups the line under it. */
    sessionId: string | null;
}

export interface NotifyDeps {
    db: Database;
    loadRules: LoadProjectRules;
    inbox(line: NotifyLine): Promise<void>;
    /** A call runs on this Mac now, and the owner lets banners wait for its end. Absent: nothing holds one. */
    inCall?(): Promise<boolean>;
}

export interface NotifyReport {
    seen: number;
    sent: number;
    cursor: number;
}

const CURSOR = "notify";
const LEASE_MS = 120_000;
const BATCH = 500;

const ACTION_WORDS: Record<NotifyAction, string> = {
    spotted: "spotted",
    accepted: "accepted",
    claimed: "claimed",
    fixed: "is fixed and waits for the owner's confirm",
    finished: "finished",
    reopened: "reopened",
    "reopen-undelivered": "reopened, and no session took the message",
    dropped: "dropped",
    commented: "has a new comment",
    "sync-held": "has a change held for a lead or the owner",
    "sync-failed": "could not be pushed",
    // A note effect moves nothing, so the word says only that a trigger fired; the text says what it did.
    triggered: "had a trigger fire",
    due: "is due",
    "wait-nudge": "still waits",
    urgent: "is new and critical",
};

/** A trigger that ends the item ("he answered the mail") did more than fire. */
const endedByEvent = (change: Change, item: Pick<Item, "state">): boolean =>
    change.kind === "triggered" &&
    (change.payload as TriggeredPayload).trigger.effect === "finish" &&
    item.state === "done";

const NOTICE_WORDS: Record<OwnerNotice, string> = {
    watched: "changed (you watch it)",
    mentioned: "mentions you",
};

/** The owner's own notice for a change, when its switch is on; none for the owner's own changes. */
export function ownerNoticeOf(db: Database, change: Change, switches: NoticeSwitches): OwnerNotice | null {
    if (identityOf(change.actor).ownerKind) {
        return null;
    }

    if (switches.mentions && (change.kind === "commented" || change.kind === "comment-edited")) {
        const payload = change.payload !== null && typeof change.payload === "object" ? change.payload : {};
        const stored = Reflect.get(payload, "mentions");
        const text = Reflect.get(payload, "text");
        const names = Array.isArray(stored) ? stored.map(String) : typeof text === "string" ? mentionsOf(text) : [];

        if (names.some((name) => OWNER_NAMES.includes(name))) {
            return "mentioned";
        }
    }

    if (!switches.watched || change.kind === "delivered") {
        return null;
    }

    const watched = db.query<{ item: string }, [string]>("SELECT item FROM watches WHERE who = ?").all(OWNER_WATCHER);
    const items = new Set(watched.map((row) => row.item));

    if (items.size === 0) {
        return null;
    }

    return items.has(change.item) || ancestorsOf(db, change.item).some((row) => items.has(row.ref)) ? "watched" : null;
}

/**
 * Claim delivery after loading rules. Advance through the journal only when each line has been delivered or skipped.
 */
export async function runNotifyOnce(deps: NotifyDeps): Promise<NotifyReport> {
    const { db } = deps;
    await tellHeld(deps);
    // A new cursor starts at the journal's head: the first pass never tells about the store's whole history.
    db.run("INSERT OR IGNORE INTO cursors (consumer, seq) SELECT ?, COALESCE(MAX(seq), 0) FROM changes", [CURSOR]);
    const cursorQuery = db.query<{ seq: number }, [string]>("SELECT seq FROM cursors WHERE consumer = ?");
    const start = cursorQuery.get(CURSOR)?.seq ?? 0;
    const changes = selectChangesAfter(db, start, BATCH);
    const last = changes.at(-1);

    if (last === undefined) {
        return { seen: 0, sent: 0, cursor: start };
    }

    const batch = changes.flatMap((change) => {
        const action = notifyActionOf(change);
        const item = action === null ? null : selectItem(db, change.item);
        return action !== null && item !== null ? [{ change, action, item }] : [];
    });
    const projects = await loadRulesForItems(batch, deps.loadRules);
    const switches = parseNotices(uiGet(db, [NOTICES_KEY])[NOTICES_KEY]?.value).surfaces.widget;
    // One watched line per item and pass: an agent that edits a watched item five times in one write is one line.
    const watchedSent = new Set<string>();
    const token = randomUUID();
    const now = new Date();
    const lease = db.run(
        "UPDATE cursors SET lease_owner = ?, lease_until = ? WHERE consumer = ? AND (lease_owner IS NULL OR lease_until <= ?)",
        [token, new Date(now.getTime() + LEASE_MS).toISOString(), CURSOR, now.toISOString()]
    );
    const claimedAfter = cursorQuery.get(CURSOR)?.seq ?? start;

    if (lease.changes === 0) {
        return { seen: 0, sent: 0, cursor: claimedAfter };
    }

    const ready = new Map(batch.map((entry) => [entry.change.seq, entry]));
    let cursor = claimedAfter;
    let seen = 0;
    let sent = 0;

    try {
        for (const change of changes) {
            if (change.seq <= claimedAfter) {
                continue;
            }

            const now = new Date();
            const renew = db.run(
                "UPDATE cursors SET lease_until = ? WHERE consumer = ? AND lease_owner = ? AND lease_until > ?",
                [new Date(now.getTime() + LEASE_MS).toISOString(), CURSOR, token, now.toISOString()]
            );

            if (renew.changes === 0) {
                break;
            }

            const entry = ready.get(change.seq);
            let told = false;

            if (entry !== undefined) {
                const { action, item } = entry;
                const resolved = resolveNotify(projects.get(item.project)?.loaded.notifyLayers ?? [], {
                    type: item.type,
                    action,
                    ...(item.severity !== null && item.severity !== undefined ? { severity: item.severity } : {}),
                    production: item.fields.production === true,
                });

                if (resolved.level === "inbox" || resolved.level === "banner") {
                    const waits = resolved.level === "banner" && (await deps.inCall?.()) === true;

                    await deps.inbox({
                        item: item.id,
                        project: item.project,
                        type: item.type,
                        action,
                        level: waits ? "inbox" : resolved.level,
                        title: `${item.type} ${item.id} ${endedByEvent(change, item) ? "is done: its event came" : ACTION_WORDS[action]}`,
                        // A firing or a reminder says what happened: "Banner text: MR !17 was approved; the wait … is
                        // cleared", "Banner text: due today, 2026-12-15".
                        text:
                            change.kind === "triggered" || change.kind === "reminded"
                                ? `${item.title}: ${(change.payload as TriggeredPayload | RemindedPayload).text}`
                                : `${item.title}\n\n${item.project} · decided by ${resolved.from}`,
                        ...sourceOf(item),
                        sessionId: change.actor.sessionId,
                    });

                    if (waits) {
                        holdBanner(db, item);
                    }

                    sent++;
                    told = true;
                }
            }

            const notice = told ? null : ownerNoticeOf(db, change, switches);
            const noticed = notice === null ? null : selectItem(db, change.item);

            if (notice !== null && noticed !== null && !(notice === "watched" && watchedSent.has(noticed.id))) {
                await deps.inbox({
                    item: noticed.id,
                    project: noticed.project,
                    type: noticed.type,
                    action: notice,
                    level: "inbox",
                    title: `${noticed.type} ${noticed.id} ${NOTICE_WORDS[notice]}`,
                    text: `${noticed.title}\n\n${actorLabel(change.actor)} ${change.kind}${changeSummary(change)}`,
                    sessionId: change.actor.sessionId,
                });
                sent++;

                if (notice === "watched") {
                    watchedSent.add(noticed.id);
                }
            }

            const advanced = db.run("UPDATE cursors SET seq = ? WHERE consumer = ? AND lease_owner = ?", [
                change.seq,
                CURSOR,
                token,
            ]);

            if (advanced.changes === 0) {
                break;
            }

            cursor = change.seq;
            seen++;
        }

        return { seen, sent, cursor };
    } finally {
        db.run("UPDATE cursors SET lease_owner = NULL, lease_until = NULL WHERE consumer = ? AND lease_owner = ?", [
            CURSOR,
            token,
        ]);
    }
}
