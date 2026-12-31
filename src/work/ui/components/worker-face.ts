/**
 * Who a stored value names, for the one worker face (`WorkerName.tsx`) and the person picker (work UX round 4, point
 * 12): a worker stamp, the store's worker label, a whole session id, the owner, or a typed name, joined with what the
 * `sessions` read knows of the session. Pure, so the faces and the picker's groups are tested without a browser.
 */

import { formatDate } from "@app/work/ui/lib/dates";
import { HARNESS_NAMES } from "@app/work/ui/lib/harness-names.generated";
import { mentionName, OWNER_NAMES } from "@genesiscz/utils/work/mentions";
import { actorName } from "@genesiscz/utils/work/model/identity";
import type { ROLES } from "@genesiscz/utils/work/model/vocab";
import type { SessionRow } from "@genesiscz/utils/work/sessions";

/** A whole session id, as the store keeps an agent assignee. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The store's label of a session: "claude-code 3f4e9da4" (rows), or "claude-code · 3f4e9da4" (the older detail). */
const SESSION_LABEL = /^(\S+)\s+(?:·\s+)?([0-9a-f]{8})$/i;
const OWNER = /^(owner|me)(\s*·\s*\S.*)?$/i;
/** The store's stamp of an owner's claim from a surface with no session: "web ?" (W1-13). */
const OWNER_CLAIM = /^(\S+) \?$/;

/** The parts of a worker stamp the face reads (`WorkerStamp` of the store). */
export interface WorkerStampLike {
    kind: string;
    harness: string;
    sessionId: string | null;
    sessionTitle: string | null;
    model: string | null;
}

export interface WorkerFace {
    kind: "session" | "owner" | "name";
    /** The words to show for an owner or a name. */
    text: string;
    /** The store's worker label: the key of the worker's card on the Workers page. */
    label: string;
    harness: string | null;
    /** The harness's name ("Claude Code"): the `sessions` read's, else the drivers' (`harnessName`). */
    harnessLabel: string | null;
    shortId: string | null;
    /** The whole id, when the stamp or the read knows it. */
    sessionId: string | null;
    title: string | null;
    /** The session's whole title, for a search; set only when `title` is a cut of it. */
    fullTitle?: string;
    model: string | null;
    project: string | null;
    live: boolean | null;
    lastAt: string | null;
}

function nameFace(text: string, kind: "owner" | "name"): WorkerFace {
    return {
        kind,
        text,
        label: text,
        harness: null,
        harnessLabel: null,
        shortId: null,
        sessionId: null,
        title: null,
        model: null,
        project: null,
        live: null,
        lastAt: null,
    };
}

/**
 * A harness's name by the word the store writes ("claude-code") or its id ("claude"), from the drivers' generated table,
 * so a face names its harness before the `sessions` read ends and for a session no read knows; null for a word no
 * driver claims. The native mirror is `WorkSessionFace.harnessName`.
 */
export function harnessName(word: string | null): string | null {
    if (word === null) {
        return null;
    }

    const key = word.toLowerCase();
    const named = HARNESS_NAMES.find(
        (harness) => harness.agent.toLowerCase() === key || harness.id.toLowerCase() === key
    );
    return named?.label ?? null;
}

/** A session without a title of its own carries its whole first prompt as one; a name is one line. */
const TITLE_CHARS = 120;

function shortTitle(title: string | null): string | null {
    const line = title?.trim().split("\n", 1)[0].trim() ?? "";
    // Counted in code points: a cut in UTF-16 units can leave half of an emoji.
    const points = [...line];
    return points.length > TITLE_CHARS
        ? `${points
              .slice(0, TITLE_CHARS - 1)
              .join("")
              .trimEnd()}…`
        : line.length > 0
          ? line
          : null;
}

function sessionFace(input: {
    harness: string | null;
    id: string;
    title: string | null;
    model: string | null;
    row: SessionRow | undefined;
    /** `id` is a whole session id (a stamp's, a UUID or a row's), not the short id of a worker label. */
    whole: boolean;
}): WorkerFace {
    const { row } = input;
    const harness = input.harness ?? row?.harness ?? null;
    const harnessLabel = row?.harnessLabel ?? harnessName(harness);
    const shortId = input.id.slice(0, 8);
    const sessionId = row?.sessionId ?? (input.whole ? input.id : null);
    // A person says the harness by its name ("Claude Code"); the label keeps the store's word, the key of its card.
    const said = harnessLabel ?? harness;
    const title = shortTitle(input.title) ?? shortTitle(row?.title ?? null);
    const whole = (shortTitle(input.title) === null ? row?.title : input.title)?.trim();
    return {
        kind: "session",
        text: said !== null ? `${said} ${shortId}` : shortId,
        label: harness !== null ? `${harness} ${shortId}` : shortId,
        harness,
        harnessLabel,
        shortId,
        sessionId,
        title,
        ...(whole && whole !== title ? { fullTitle: whole } : {}),
        model: input.model ?? row?.model ?? null,
        project: row?.project ?? null,
        live: row?.live ?? null,
        lastAt: row?.lastAt ?? null,
    };
}

function sameHarness(a: string | null, b: string): boolean {
    return a === null || a.toLowerCase() === b.toLowerCase();
}

/** Who a stored value names, with what the `sessions` read knows of it; a value it cannot place stays a plain name. */
export function workerFace(
    who: string | WorkerStampLike,
    sessions: readonly SessionRow[] | null | undefined
): WorkerFace {
    const rows = sessions ?? [];

    if (typeof who !== "string") {
        if (who.kind === "owner") {
            return nameFace(who.harness.length > 0 ? `Owner · ${who.harness}` : "Owner", "owner");
        }

        if (who.kind !== "agent" || who.sessionId === null || who.sessionId.length === 0) {
            return nameFace(who.sessionTitle ?? actorName(who.harness), "name");
        }

        const id = who.sessionId;
        return sessionFace({
            harness: who.harness,
            id,
            title: who.sessionTitle,
            model: who.model,
            row: rows.find((row) => row.sessionId === id),
            whole: true,
        });
    }

    const text = who.trim();
    const claim = OWNER_CLAIM.exec(text);

    // The owner's words on screen, the store's label kept as the key of the card on the Workers page.
    if (claim !== null) {
        return { ...nameFace(`Owner · ${claim[1]}`, "owner"), label: text };
    }

    if (OWNER.test(text)) {
        return nameFace(text.replace(/^(owner|me)/i, "Owner"), "owner");
    }

    // A row of the sessions read by its whole id first: an id that is no UUID ("s-plain") is a session too.
    const exact = rows.find((row) => row.sessionId.toLowerCase() === text.toLowerCase());

    if (exact !== undefined || SESSION_ID.test(text)) {
        return sessionFace({ harness: null, id: text, title: null, model: null, row: exact, whole: true });
    }

    const label = SESSION_LABEL.exec(text);

    if (label !== null) {
        const [, harness, shortId] = label;
        const matches = rows.filter(
            (row) => row.sessionId.startsWith(shortId.toLowerCase()) && sameHarness(harness, row.harness)
        );
        // Two sessions that share the short id: the label names neither for sure, so no row lends its title or id.
        return sessionFace({
            harness,
            id: shortId,
            title: null,
            model: null,
            row: matches.length === 1 ? matches[0] : undefined,
            whole: false,
        });
    }

    return nameFace(text, "name");
}

/**
 * A face as words where only text fits beside other words (a line of the item's activity, a lane's name): a session by
 * its title and short id ("Fix the login (3f4e9da4)"), else the face's own words.
 */
export function faceWords(face: WorkerFace): string {
    return face.kind === "session" && face.title !== null ? `${face.title} (${face.shortId})` : face.text;
}

/**
 * A worker value as plain words, where only text fits (a sort key, a group's name, a copied table): the owner's claim
 * "web ?" reads "Owner · web", a session its harness and short id.
 */
export function workerText(worker: string): string {
    return workerFace(worker, null).text;
}

/**
 * The tooltip of a face: its name first (the title, else the harness a person says), then the whole id, the project,
 * the model, whether it lives and when it was active (w_82sp6l3g: a session with no title never starts with its id).
 */
export function faceTooltip(face: WorkerFace): string {
    if (face.kind !== "session") {
        return face.text;
    }

    const harness = face.harnessLabel ?? face.harness;
    return [
        face.title ?? harness,
        `Session ${face.sessionId ?? `${face.shortId} (the whole id is not known here)`}`,
        face.title !== null ? harness : null,
        face.project !== null ? `Project ${face.project}` : null,
        face.model !== null ? `Model ${face.model}` : null,
        face.live === true ? "Live now" : face.live === false ? "No live place answers for it" : null,
        face.lastAt !== null ? `Last active ${formatDate(face.lastAt, "dayTime")}` : null,
    ]
        .filter((line): line is string => line !== null && line.length > 0)
        .join("\n");
}

/** How many rows each group shows at most; typing narrows them. */
const GROUP_ROWS = 20;
const ROLE_LABEL: Record<(typeof ROLES)[number], string> = {
    owner: "Owner",
    lead: "Lead",
    worker: "Worker",
    poster: "Poster",
};
const ROLE_ORDER = ["owner", "lead", "worker", "poster"] as const satisfies readonly (typeof ROLES)[number][];

/** A session's name as a mention holds it ("claude-code-3f4e9da4"): the sessions read offers the session itself. */
const SESSION_MENTION = /-[0-9a-f]{8}$/i;

/**
 * The names a picker offers after the workers: who items are assigned to or wait for, most items first, then the names
 * only a comment mentioned ("@dana"), each once whatever its case (W-10). A role word and a session's mention stay out:
 * the picker offers the roles and the sessions in their own groups.
 */
export function pickerNames(input: {
    workers: readonly string[];
    named: Readonly<Record<string, number>>;
    mentioned?: Readonly<Record<string, number>>;
}): string[] {
    const key = (name: string): string => mentionName(name).toLowerCase();
    const words = new Set<string>([...ROLE_ORDER, ...OWNER_NAMES]);
    const seen = new Set(input.workers.map(key));
    const out: string[] = [];
    const add = (name: string): void => {
        const k = key(name);

        if (k.length > 0 && !seen.has(k)) {
            seen.add(k);
            out.push(name);
        }
    };
    const byCount = (counts: Readonly<Record<string, number>>): string[] =>
        Object.entries(counts)
            .sort((a, b) => b[1] - a[1])
            .map(([name]) => name);

    for (const name of byCount(input.named)) {
        add(name);
    }

    for (const name of byCount(input.mentioned ?? {})) {
        if (!words.has(name.toLowerCase()) && !SESSION_MENTION.test(name)) {
            add(name);
        }
    }

    return out;
}

export interface PersonRow {
    key: string;
    value: string;
    group: "live" | "before" | "words";
    face: WorkerFace;
    /** The project and how long ago it was active, for a session. */
    hint?: string;
}

function sessionValue(face: WorkerFace, sessionAs: "label" | "id"): string {
    return sessionAs === "id" && face.sessionId !== null ? face.sessionId : face.label;
}

function hintOf(row: Pick<SessionRow, "project" | "lastAt">): string {
    return [row.project, `active ${formatDate(row.lastAt, "relative")}`].filter((part) => part !== null).join(" · ");
}

function matches(row: PersonRow, needle: string): boolean {
    const face = row.face;
    return [
        face.fullTitle ?? face.title,
        face.text,
        face.sessionId,
        face.shortId,
        face.project,
        face.harness,
        face.harnessLabel,
        row.hint,
    ]
        .filter((part): part is string => typeof part === "string")
        .some((part) => part.toLowerCase().includes(needle));
}

/** The rows of the picker, in their groups and order, narrowed by the typed text. */
export function personRows(input: {
    sessions: readonly SessionRow[] | null | undefined;
    workers: readonly string[];
    names: readonly string[];
    project?: string;
    needle: string;
    sessionAs: "label" | "id";
    sessionsOnly: boolean;
}): PersonRow[] {
    const sessions = input.sessions ?? [];
    const rows: PersonRow[] = [];
    const listed = new Set<string>();
    // One row per person: a name without regard to case ("dana" and "Dana" are one person), in the first form met,
    // which is the most used one (the workers and the names come most active first) (Y-15).
    const add = (row: PersonRow): void => {
        const key = row.face.sessionId ?? row.face.label.toLowerCase();

        if (!listed.has(key)) {
            listed.add(key);
            rows.push(row);
        }
    };

    for (const session of sessions.filter((entry) => entry.live === true)) {
        const face = workerFace(session.sessionId, sessions);
        add({
            key: `live:${session.sessionId}`,
            value: sessionValue(face, input.sessionAs),
            group: "live",
            face,
            hint: hintOf(session),
        });
    }

    for (const name of [...input.workers, ...input.names]) {
        const face = workerFace(name, sessions);

        if (input.sessionsOnly && face.kind !== "session") {
            continue;
        }

        const row = face.sessionId !== null ? sessions.find((entry) => entry.sessionId === face.sessionId) : undefined;
        add({
            key: `before:${name}`,
            value: face.kind === "session" ? sessionValue(face, input.sessionAs) : name,
            group: "before",
            face,
            ...(row !== undefined ? { hint: hintOf(row) } : {}),
        });
    }

    // Sessions the store names on this project's items that are not its workers now (a maker, an assignee).
    for (const session of sessions) {
        if (input.project !== undefined && session.projects.includes(input.project)) {
            const face = workerFace(session.sessionId, sessions);
            add({
                key: `before:${session.sessionId}`,
                value: sessionValue(face, input.sessionAs),
                group: "before",
                face,
                hint: hintOf(session),
            });
        }
    }

    if (!input.sessionsOnly) {
        for (const role of ROLE_ORDER) {
            const face: WorkerFace = { ...workerFace(role, sessions), kind: "name", text: ROLE_LABEL[role] };
            add({ key: `words:${role}`, value: role, group: "words", face });
        }
    }

    const narrowed = input.needle === "" ? rows : rows.filter((row) => matches(row, input.needle));
    const shown = { live: 0, before: 0, words: 0 };
    return narrowed.filter((row) => {
        shown[row.group] += 1;
        return shown[row.group] <= GROUP_ROWS;
    });
}
