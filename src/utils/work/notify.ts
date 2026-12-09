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
import { MENTION_KEY_PREFIX } from "./mentions";
import type { Change } from "./model/change";
import type { DeliveredPayload, MovedPayload, PairedPayload } from "./model/payloads";
import { type ItemType, SEVERITIES, type Severity } from "./model/vocab";
import type { NotifyAction, NotifyLevel, NotifyRule, NotifySurface, ProjectRules } from "./rules/config";
import { type LoadProjectRules, loadRulesForItems } from "./rules/load";
import type { NotifyLayer, NotifyLayerInput } from "./rules/resolve";
import { selectChangesAfter, selectItem } from "./store/rows";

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
    if (q.action === "fixed") {
        return "inbox";
    }

    if (q.action === "reopen-undelivered" && rank(q.severity) <= rank("high")) {
        return "inbox";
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
        case "created":
            return (change.payload as { state?: string }).state === "spotted" ? "spotted" : null;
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
    action: NotifyAction;
    level: NotifyLevel;
    title: string;
    text: string;
    /** The session that made the change, so the inbox groups the line under it. */
    sessionId: string | null;
}

export interface NotifyDeps {
    db: Database;
    loadRules: LoadProjectRules;
    inbox(line: NotifyLine): Promise<void>;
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
};

/**
 * Claim delivery after loading rules. Advance through the journal only when each line has been delivered or skipped.
 */
export async function runNotifyOnce(deps: NotifyDeps): Promise<NotifyReport> {
    const { db } = deps;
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

            if (entry !== undefined) {
                const { action, item } = entry;
                const resolved = resolveNotify(projects.get(item.project)?.loaded.notifyLayers ?? [], {
                    type: item.type,
                    action,
                    ...(item.severity !== null && item.severity !== undefined ? { severity: item.severity } : {}),
                    production: item.fields.production === true,
                });

                if (resolved.level === "inbox" || resolved.level === "banner") {
                    await deps.inbox({
                        item: item.id,
                        project: item.project,
                        type: item.type,
                        action,
                        level: resolved.level,
                        title: `${item.type} ${item.id} ${ACTION_WORDS[action]}`,
                        text: `${item.title}\n\n${item.project} · decided by ${resolved.from}`,
                        sessionId: change.actor.sessionId,
                    });
                    sent++;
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
