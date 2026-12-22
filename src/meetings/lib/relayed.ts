import { join } from "node:path";
import { callerRecordLine } from "@genesiscz/utils/agent/identity/caller-record";
import type { AgentInstructionSeverity, AgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { env } from "@genesiscz/utils/env";
import type { AreaClients } from "@genesiscz/utils/genesis-tools";
import {
    createRequestJournal,
    type RequestJournal,
    type RequestView,
} from "@genesiscz/utils/genesis-tools/areas/person/journal";
import type { NoticeInput, RequestOutcome, RequestRow } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { sha256Json } from "@genesiscz/utils/hash";
import { logger } from "@genesiscz/utils/logger";
import type { AgentActor, DecisionActor, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { withQueuedFileLock } from "@genesiscz/utils/storage/file-lock";
import { sandboxInstalled } from "@genesiscz/utils/storage/real-home-guard";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { DecisionAction, JournalReadEntry } from "./decision-actions";
import { itemIdOf, shownValue, spanOf } from "./decision-journal";
import { itemLines } from "./listen-answers";
import { questionLabel } from "./questions";
import type { MeetingsClient } from "./service/client";
import { errorText } from "./shared";

/**
 * An answer an agent relayed from the user (D443, 2026-11-24): the agent wrote what the user said in chat, so the
 * journal names the agent, and voice learning and backfill use only a person's decisions. One confirmation request
 * asks the user whether those answers are theirs: each row an answer with the user's quoted words and a Play button,
 * ticked on its own. Each ticked row is decided again as the user's (`request` actor, `relayedBy` the agent), in one
 * journal entry that replaces the agent's, so its Undo brings the agent's answer back. Anything else leaves the
 * agent's answers as they are.
 */

/** The decisions a confirmation can adopt: what carries an answer a person gave. */
export const RELAYED_ACTIONS: ReadonlySet<string> = new Set<DecisionAction["kind"]>(["answer", "confirm", "reject"]);

const CONFIRM_AS_MINE = "Confirm as mine";
const NOT_NOW = "Not now";

/** The part of the person area a relayed confirmation calls. */
export type RelayedConfirmDoor = { person: Pick<AreaClients["person"], "confirm"> };

/** The person area's request journal as a confirmation reads it: the newest attempt's state, and its withdrawal. */
export type RelayedRequests = Pick<RequestJournal, "get" | "withdraw" | "claim"> &
    Partial<Pick<RequestJournal, "list" | "pending">>;

/**
 * How long a request may wait after its post for the worker that shows its window: a rerun inside it treats the
 * window as on screen, so a quick rerun does not withdraw a window that is about to open.
 */
export const RELAYED_WINDOW_START_MS = 30_000;

/** One meeting's items to confirm; an item is an id (`i42`) or a question label (`Q12`). */
export interface RelayedGroup {
    meeting: string;
    items: string[];
}

/** One agent decision the user may adopt: the item, the entry that decided it, and what the row shows. */
export interface RelayedRow {
    meeting: Pick<MeetingRecord, "id" | "title">;
    /** The item the journal decides again: an answer's own question, else the named item. */
    item: string;
    label: string;
    entry: JournalReadEntry;
    relayer: AgentActor;
}

/** An item that is not an agent's standing decision, and why. */
export interface RelayedSkip {
    meeting: string;
    item: string;
    reason: string;
}

export interface RelayedResult {
    request?: string;
    /** The journal entries that made the user's decisions, one per adopted agent entry. */
    adopted: { meeting: string; items: string[]; token: string }[];
    /** Rows the user unticked: they stay the agent's. */
    left: { meeting: string; item: string }[];
    skipped: RelayedSkip[];
    /** For an agent: what to tell the user and what to run next. Absent when every ticked row was adopted. */
    instructions?: AgentInstructions;
}

/** The row of an agent's entry for one item: the request's rows and the service's check share it. */
export function relayedRowId(meeting: string, item: string, token: string): string {
    return `${meeting}/${item}/${token}`;
}

/**
 * One request family per set of rows: the same items again read the answer to the newest attempt at asking about them
 * ({@link relayedAttemptId}).
 */
export function relayedRequestId(rows: readonly Pick<RelayedRow, "meeting" | "item" | "entry">[]): string {
    const ids = rows.map((row) => relayedRowId(row.meeting.id, row.item, row.entry.token)).sort();
    return `relayed:${sha256Json(ids)}`;
}

/**
 * The id of the `attempt`th request about one set of rows: the first keeps the family id, each later one adds its
 * number, so the request journal keeps every attempt and a rerun finds the newest.
 */
export function relayedAttemptId(family: string, attempt: number): string {
    return attempt <= 1 ? family : `${family}:${attempt}`;
}

/** The items of `--confirm-relayed`: `i42` in the named meeting, `<meeting>:Q2` in another one. */
export function relayedGroups(meeting: string, refs: readonly string[]): RelayedGroup[] {
    const groups = new Map<string, string[]>([[meeting, []]]);

    for (const value of refs) {
        const ref = value.trim().replace(/[.,;:]+$/u, "");
        const cut = ref.lastIndexOf(":");
        const [where, item] = cut > 0 ? [ref.slice(0, cut), ref.slice(cut + 1)] : [meeting, ref];
        groups.set(where, [...(groups.get(where) ?? []), item]);
    }

    return [...groups].filter(([, items]) => items.length > 0).map(([where, items]) => ({ meeting: where, items }));
}

/**
 * The quoted words as the user wrote them: an agent that passed the reason through a shell left a backslash before
 * each quote mark or backslash in them, once or several times over (`\\\"Word\\\"`), and a run of backslashes at the
 * end escaped the closing quote mark.
 */
function unescapedWords(words: string): string {
    let text = words.replace(/\\+$/u, "");

    for (;;) {
        const next = text.replace(/\\(["\\\u201C\u201D])/gu, "$1");

        if (next === text) {
            return text;
        }

        text = next;
    }
}

/** The words the user said, as the agent quoted them in the decision's reason; the whole reason when it quotes none. */
export function relayedQuote(entry: Pick<JournalReadEntry, "reason" | "action">): string | undefined {
    const reason = entry.reason?.trim();
    const comment = entry.action.kind === "answer" ? entry.action.comment?.trim() : undefined;
    const text = reason || comment;

    if (!text) {
        return undefined;
    }

    const first = text.search(/["\u201C]/u);
    const last = Math.max(text.lastIndexOf('"'), text.lastIndexOf("\u201D"));
    return first >= 0 && last > first ? unescapedWords(text.slice(first + 1, last)).trim() || text : text;
}

/** Who relayed it, in the words a row has room for: "Claude Code, session f94af8c6 · opus · GenesisTools on feat/x". */
function relayerText(actor: AgentActor): string {
    return actor.caller
        ? callerRecordLine(actor.caller)
        : `${actor.harness}${actor.session ? `, session ${actor.session.slice(0, 8)}` : ""}`;
}

/**
 * The standing decision of one item, when it is an agent's answer, confirm or reject: the entry its `decision.token`
 * names. An open item, a person's decision, a rule's and an undone one are skipped with the reason.
 */
export function relayedOf(options: {
    record: MeetingRecord;
    ref: string;
    entries: readonly JournalReadEntry[];
}): { row: RelayedRow } | { skip: string } {
    const { record, ref, entries } = options;
    let id: string;

    try {
        id = itemIdOf(record, ref);
    } catch (error) {
        return { skip: errorText(error) };
    }

    const item = record.items.find((each) => each.id === id);

    if (!item) {
        return { skip: `there is no item ${ref}` };
    }

    const token = item.decision?.token;

    if (item.status === "suggested" || !token) {
        return { skip: "it is not decided" };
    }

    const entry = entries.find((each) => each.token === token);

    if (!entry || entry.revertedBy) {
        return { skip: "the decision that set it is not in the journal" };
    }

    if (!RELAYED_ACTIONS.has(entry.action.kind)) {
        return { skip: `it was decided by a ${entry.action.kind}, which carries no answer of the user` };
    }

    if (entry.actor.kind !== "agent") {
        return {
            skip:
                entry.actor.kind === "rule"
                    ? "a rule decided it, not an agent"
                    : "it is a person's decision already, so nothing is relayed",
        };
    }

    const decided = entry.action.kind === "answer" ? (entry.question ?? id) : id;
    const label = item.kind === "question" ? questionLabel(record, decided) : decided;
    return {
        row: { meeting: { id: record.id, title: record.title }, item: decided, label, entry, relayer: entry.actor },
    };
}

/** A stretch of the meeting a row's Play button plays, in transcript seconds. */
export interface RelayedPlay {
    fromSec: number;
    toSec: number;
}

/**
 * The longest stretch a row plays: enough to hear who speaks and what is said, never a question's whole context (a
 * question about a speaker can span forty minutes of the meeting).
 */
export const RELAYED_CLIP_MAX_SEC = 30;

/** A row whose lines the transcript does not show plays this much from the item's time. */
const RELAYED_FALLBACK_SEC = 5;

/** A stretch shorter than this is one instant: a range or question whose from and to are one second. */
const INSTANT_SEC = 1;

type MeetingItem = MeetingRecord["items"][number];

/**
 * The lines one item is about, as `look` names them: a range's own lines (its label's lines that start inside it); a
 * range, question or word at one instant the line that starts at that second (`TranscriptLines.resolve`, as voice
 * samples read it since 8010f25684); a question the lines of the items its answer decides.
 */
function ownLines(record: MeetingRecord, item: MeetingItem, lines: TranscriptLines): RelayedPlay[] {
    const spans = (indexes: readonly number[]): RelayedPlay[] => indexes.flatMap((index) => lines.span(index) ?? []);
    const address = item.evidence?.transcriptLine;
    const lineAt = (atSec: number, labels: readonly string[]): RelayedPlay[] => {
        const found = lines.resolve(
            { atSec, ...(typeof address === "number" && Number.isInteger(address) ? { line: address } : {}) },
            (entry) => labels.length === 0 || labels.includes(entry.speaker)
        );
        return found.kind === "found" ? spans([found.index]) : [];
    };
    const inRange = (fromSec: number, toSec: number, labels: readonly string[]): RelayedPlay[] =>
        toSec - fromSec < INSTANT_SEC
            ? lineAt(fromSec, labels)
            : spans(itemLines(item, lines).map((line) => line.index));

    switch (item.kind) {
        case "question": {
            const decided = record.items
                .filter((one) => one.kind !== "question" && item.decides.includes(one.id))
                .flatMap((one) => ownLines(record, one, lines));
            const labels = Array.isArray(item.evidence?.labels)
                ? item.evidence.labels.filter((label): label is string => typeof label === "string")
                : [];
            return decided.length ? decided : inRange(item.fromSec, item.toSec, labels);
        }
        case "speaker-range":
        case "label":
            return inRange(item.fromSec, item.toSec, [item.label]);
        case "removal":
            return inRange(item.fromSec, item.toSec, []);
        case "term":
        case "join":
            return item.atSec === undefined ? [] : lineAt(item.atSec, []);
    }
}

/**
 * What a row's Play button plays: the lines its decision is about, from the first one's start to the last one's end,
 * at most {@link RELAYED_CLIP_MAX_SEC} long. `tools meetings play --at --to` pads that stretch as every Moment of a
 * range is padded (`playback.listen.padBeforeSec` and `padAfterSec`), so a one-second line is heard with its
 * surroundings. Without the transcript's lines, the item's own range or a few seconds from its time; undefined only
 * for an item with no time at all.
 */
export function relayedClip(
    record: MeetingRecord,
    item: MeetingItem,
    lines: TranscriptLines | undefined
): RelayedPlay | undefined {
    const own = lines ? ownLines(record, item, lines).sort((a, b) => a.fromSec - b.fromSec) : [];
    const span = spanOf(item);
    const fromSec = own[0]?.fromSec ?? span?.fromSec;

    if (fromSec === undefined) {
        return undefined;
    }

    const endSec = own.length
        ? Math.max(...own.map((one) => one.toSec))
        : span && span.toSec - span.fromSec >= INSTANT_SEC
          ? span.toSec
          : fromSec + RELAYED_FALLBACK_SEC;
    return { fromSec, toSec: Math.min(Math.max(endSec, fromSec + INSTANT_SEC), fromSec + RELAYED_CLIP_MAX_SEC) };
}

/**
 * What one row shows: the item and its decision, the user's words, where it is, and Play for the lines it is about
 * (`relayedClip`). Every row with a time has Play; for a meeting with no sound the window dims it and says why.
 */
const ROW_TITLE_MAX = 200;

/** A relay row's title: the label, then the decision. A long label is cut so the decision stays whole at the end. */
export function relayedTitle(label: string, decision: string): string {
    const whole = `${label} · ${decision}`;

    if (whole.length <= ROW_TITLE_MAX) {
        return whole;
    }

    const room = ROW_TITLE_MAX - " · ".length - decision.length - 1;
    return room > 0 ? `${label.slice(0, room)}… · ${decision}` : whole.slice(0, ROW_TITLE_MAX);
}

/** Whether a row shows `answer` whole: at the end of its title, or, when the title cannot hold it, first in its detail. */
function showsAnswer(row: Pick<RequestRow, "title" | "detail">, answer: string): boolean {
    const line = `Answer: ${answer}`;
    return row.title.endsWith(` · ${answer}`) || row.detail === line || Boolean(row.detail?.startsWith(`${line} · `));
}

function requestRow(row: RelayedRow, record: MeetingRecord, play?: RelayedPlay): RequestRow {
    const item = record.items.find((each) => each.id === row.item);
    const action = row.entry.action;
    const decision =
        action.kind === "answer"
            ? action.answer
            : action.kind === "reject"
              ? `rejected: ${shownValue(item) ?? row.item}`
              : (shownValue(item) ?? "confirmed");
    const span = item ? spanOf(item) : undefined;
    const quote = relayedQuote(row.entry);
    const title = relayedTitle(row.label, decision);
    // An answer too long for the title is shown whole first in the line under it.
    const answerLine =
        action.kind === "answer" && !title.endsWith(` · ${action.answer}`) ? `Answer: ${action.answer}` : undefined;
    const where = [
        answerLine,
        record.title || record.id,
        span ? formatClock(span.fromSec) : undefined,
        `relayed by ${relayerText(row.relayer)}`,
    ];
    return {
        id: relayedRowId(row.meeting.id, row.item, row.entry.token),
        title,
        ...(quote ? { quote: quote.slice(0, 2000) } : {}),
        detail: where.filter(Boolean).join(" · ").slice(0, 500),
        ...(play
            ? {
                  action: {
                      kind: "play-meeting" as const,
                      label: "Play clip",
                      meeting: row.meeting.id,
                      fromSec: Math.max(0, play.fromSec),
                      toSec: play.toSec,
                  },
              }
            : {}),
    };
}

/**
 * The stretch each row plays (`relayedClip`), keyed by `relayedRowId`, over each meeting's transcript lines (absent
 * for a meeting whose transcript does not read).
 */
export function relayedPlays(
    rows: readonly RelayedRow[],
    records: ReadonlyMap<string, MeetingRecord>,
    lines: ReadonlyMap<string, TranscriptLines | undefined>
): Map<string, RelayedPlay> {
    const plays = new Map<string, RelayedPlay>();

    for (const row of rows) {
        const record = records.get(row.meeting.id);
        const item = record?.items.find((each) => each.id === row.item);
        const clip = record && item ? relayedClip(record, item, lines.get(record.id)) : undefined;

        if (clip) {
            plays.set(relayedRowId(row.meeting.id, row.item, row.entry.token), clip);
        }
    }

    return plays;
}

/** A meeting's transcript lines, as the Moment engine reads them; undefined when the transcript does not read. */
async function meetingLines(
    store: MeetingStore,
    record: MeetingRecord
): Promise<readonly TranscriptEntry[] | undefined> {
    try {
        const { OpenedMeeting } = await import("./opened-meeting");
        return (await OpenedMeeting.of(store, record).meeting()).transcript;
    } catch (error) {
        logger.debug(
            { error, meeting: record.id },
            "relayed rows: no transcript, so each row plays its item's own time"
        );
        return undefined;
    }
}

/** The window (D443): who asks, what a confirmation changes, one row per answer, and Confirm as mine / Not now. */
export function relayedRequest(
    rows: readonly RelayedRow[],
    records: ReadonlyMap<string, MeetingRecord>,
    plays: ReadonlyMap<string, RelayedPlay> = new Map()
): NoticeInput {
    const first = rows[0]!;
    const meetings = [...new Map(rows.map((row) => [row.meeting.id, row.meeting])).values()];
    const title =
        rows.length === 1
            ? `Confirm the answer you gave: ${first.label}`
            : `Confirm ${rows.length} answers you gave in chat`;
    return {
        kind: "notice",
        id: relayedRequestId(rows),
        title: title.slice(0, 200),
        reason: `An agent (${relayerText(first.relayer)}) recorded ${rows.length === 1 ? "this answer" : "these answers"} from what you said in chat, so the meeting counts ${rows.length === 1 ? "it" : "them"} as the agent's. ${CONFIRM_AS_MINE} makes each ticked one your own decision: voice samples and the meeting's learning then use it. ${NOT_NOW} leaves them as the agent's answers.`,
        fields: meetings.slice(0, 12).map((meeting) => ({
            label: "Meeting",
            value: (meeting.title || meeting.id).slice(0, 500),
            help: meeting.id,
        })),
        rows: rows
            .slice(0, 40)
            .map((row) =>
                requestRow(
                    row,
                    records.get(row.meeting.id)!,
                    plays.get(relayedRowId(row.meeting.id, row.item, row.entry.token))
                )
            ),
        buttons: { confirm: CONFIRM_AS_MINE, decline: NOT_NOW },
    };
}

/**
 * The action that decides an agent's entry again for `items`, unchanged, as its replacement: the user confirms the
 * answer the window showed, never a new one.
 */
export function adoptionAction(entry: JournalReadEntry, items: string[]): DecisionAction {
    const action = entry.action;

    if (action.kind === "answer") {
        const { knownAnswer: _replayed, replaces: _earlier, ...answer } = action;
        return { ...answer, replaces: entry.token };
    }

    if (action.kind === "confirm") {
        return {
            kind: "confirm",
            items,
            ...(action.speaker === undefined ? {} : { speaker: action.speaker }),
            ...(action.proposed === undefined ? {} : { proposed: action.proposed }),
            ...(action.reach === undefined ? {} : { reach: action.reach }),
            replaces: entry.token,
        };
    }

    if (action.kind === "reject") {
        return { kind: "reject", items, replaces: entry.token };
    }

    throw new Error(`A ${action.kind} carries no answer of the user, so a confirmation cannot adopt it.`);
}

function stopped(severity: AgentInstructionSeverity, lines: string[]): AgentInstructions {
    return { text: lines.join("\n"), severity, stop: true };
}

/** What the newest attempt at asking about these rows means for this run. */
type PriorAttempt =
    | { kind: "answered"; view: RequestView }
    | { kind: "declined"; view: RequestView }
    | { kind: "waiting"; view: RequestView }
    | { kind: "post"; attempt: number; why: string[] };

/** The newest attempt in the journal at asking about one set of rows, or null when none was posted. */
function newestAttempt(requests: RelayedRequests, family: string): { attempt: number; view: RequestView } | null {
    let newest: { attempt: number; view: RequestView } | null = null;

    for (let attempt = 1; ; attempt++) {
        const view = requests.get(relayedAttemptId(family, attempt));

        if (!view) {
            return newest;
        }

        newest = { attempt, view };
    }
}

/** Why a request that ended without the user's answer does not stop the next one. */
function endedWithoutAnswer(view: RequestView): string {
    const reason = view.outcome.reason ? ` (${view.outcome.reason})` : "";

    if (view.state === "withdrawn") {
        return `Request ${view.id} was withdrawn before the user answered it${reason}.`;
    }

    if (view.state === "obsolete") {
        return `Request ${view.id} ended obsolete before the user answered it${reason}.`;
    }

    return `Request ${view.id} ended without the user's answer, because no window reached the user${reason}.`;
}

/** A settled attempt: the user's answer, the user's Not now, or an end without an answer that a new attempt follows. */
function settledAttempt(view: RequestView, next: number, askAgain: boolean): PriorAttempt {
    if (view.outcome.status === "done") {
        return { kind: "answered", view };
    }

    if (view.outcome.status === "declined") {
        return askAgain
            ? {
                  kind: "post",
                  attempt: next,
                  why: [`The user answered ${NOT_NOW} to request ${view.id} and then asked for the window again.`],
              }
            : { kind: "declined", view };
    }

    return { kind: "post", attempt: next, why: [endedWithoutAnswer(view)] };
}

/**
 * Reads the newest attempt at asking about these rows. A done or declined one is the user's answer. One that ended
 * without an answer (withdrawn, obsolete, failed) gets a new attempt. A waiting one is never posted twice while its
 * window is on screen or about to open; it is withdrawn and asked again when it shows an older rendering of the rows
 * (`renders` false) or when no worker shows it any more (its window timed out, or none opened).
 */
async function priorAttempt(options: {
    requests: RelayedRequests;
    family: string;
    renders: (posted: NoticeInput) => boolean;
    askAgain: boolean;
}): Promise<PriorAttempt> {
    const { requests, family, askAgain } = options;
    const newest = newestAttempt(requests, family);

    if (!newest) {
        return { kind: "post", attempt: 1, why: [] };
    }

    const { view } = newest;
    const next = newest.attempt + 1;

    if (view.outcome.status !== "pending") {
        return settledAttempt(view, next, askAgain);
    }

    const withdrawn = (why: string): PriorAttempt => {
        const after = requests.get(view.id) ?? view;
        // The user can have answered between the read and the withdrawal: that answer stands.
        return after.state === "withdrawn"
            ? { kind: "post", attempt: next, why: [why] }
            : settledAttempt(after, next, askAgain);
    };
    const older = async (): Promise<PriorAttempt> => {
        await requests.withdraw(view.id);
        return withdrawn(
            `Request ${view.id} showed these answers as an older version of this command rendered them, so it was withdrawn. Its window can stay on screen until its deadline; an answer there no longer counts.`
        );
    };
    const changed = !options.renders(view.request);

    // Its worker may not show the window yet: a probe of the claim now could make that worker give up.
    if (Date.now() - Date.parse(view.request.createdAt) < RELAYED_WINDOW_START_MS) {
        return changed ? older() : { kind: "waiting", view };
    }

    // The worker that shows a window holds the request's claim while the window is on screen: a claim taken here
    // means no window shows the request any more, and the withdrawal under it keeps a late worker from showing it.
    const probe = await requests.claim(view.id, (current) => requests.withdraw(current.id));

    if (probe.claimed) {
        return withdrawn(
            `Request ${view.id} was still waiting, but no window showed it any more (its window timed out or never opened), so it was withdrawn.`
        );
    }

    if (probe.view.outcome.status !== "pending") {
        return settledAttempt(probe.view, next, askAgain);
    }

    return changed ? older() : { kind: "waiting", view: probe.view };
}

/** Makes each row the user left ticked in `request` the user's decision; the unticked ones stay the agent's. */
async function adoptTicked(options: {
    rows: readonly RelayedRow[];
    client: Pick<MeetingsClient, "call">;
    request: { id: string; rows?: RequestRow[] };
    picked: RequestOutcome["picked"];
    skipped: RelayedSkip[];
    stay: string;
}): Promise<RelayedResult> {
    const { rows, client, request, skipped, stay } = options;
    const picked = new Set(options.picked ?? (request.rows ?? []).map((row) => row.id));
    const adopted: RelayedResult["adopted"] = [];
    const left: RelayedResult["left"] = [];
    const groups = new Map<string, RelayedRow[]>();

    for (const row of rows) {
        if (!picked.has(relayedRowId(row.meeting.id, row.item, row.entry.token))) {
            left.push({ meeting: row.meeting.id, item: row.label });
            continue;
        }

        const key = `${row.meeting.id}\u0000${row.entry.token}`;
        groups.set(key, [...(groups.get(key) ?? []), row]);
    }

    for (const group of groups.values()) {
        const { meeting, entry } = group[0]!;
        const items = group.map((row) => row.item);

        try {
            const decided = await client.call("decision.apply", {
                meeting: meeting.id,
                action: adoptionAction(entry, items),
                ...(entry.reason ? { reason: entry.reason } : {}),
                confirmedBy: { request: request.id },
            });

            if (decided.entry) {
                // One entry can apply some items of the group and skip others (an item changed while the window was open).
                const stayed = new Map(decided.skipped.map((skip) => [skip.id, skip.reason]));
                const applied = group.filter((row) => !stayed.has(row.item));

                if (applied.length > 0) {
                    adopted.push({
                        meeting: meeting.id,
                        items: applied.map((row) => row.label),
                        token: decided.entry.token,
                    });
                }

                skipped.push(
                    ...group
                        .filter((row) => stayed.has(row.item))
                        .map((row) => ({ meeting: meeting.id, item: row.label, reason: stayed.get(row.item)! }))
                );
            } else {
                skipped.push(
                    ...group.map((row) => ({
                        meeting: meeting.id,
                        item: row.label,
                        reason: decided.skipped[0]?.reason ?? "the journal changed nothing",
                    }))
                );
            }
        } catch (error) {
            skipped.push(...group.map((row) => ({ meeting: meeting.id, item: row.label, reason: errorText(error) })));
        }
    }

    // Any skipped item is reported, also one the check before the adoption set aside while every group was adopted.
    const failed = skipped.length > 0;
    const notes = [
        ...(left.length
            ? [
                  `The user left out ${left.map((row) => `${row.meeting} ${row.item}`).join(", ")}: ${stay.charAt(0).toLowerCase()}${stay.slice(1)} Do not ask again for them unless the user tells you to.`,
              ]
            : []),
        ...(failed ? skipped.map((skip) => `${skip.meeting} ${skip.item}: ${skip.reason}`) : []),
    ];
    return {
        request: request.id,
        adopted,
        left,
        skipped,
        ...(notes.length ? { instructions: { text: notes.join("\n"), severity: "warning", stop: false } } : {}),
    };
}

interface ConfirmationOptions {
    groups: readonly RelayedGroup[];
    store: MeetingStore;
    client: Pick<MeetingsClient, "call">;
    /** The command or call that runs this again. */
    rerun: string;
    /** The same command for when the user asks for the window again after answering Not now. */
    rerunAskingAgain: string;
    /** The user asked for the window again: an earlier Not now no longer stops a new request. */
    askAgain?: boolean;
    /** A newly saved relay from one agent. Never batch a receipt lookup. */
    fresh?: boolean;
    gt?: RelayedConfirmDoor;
    /** The person area's request journal; the default is the one the person area writes. */
    requests?: RelayedRequests;
    /** A meeting's transcript lines, for each row's Play; the default reads the meeting's source. */
    transcript?: (record: MeetingRecord) => Promise<readonly TranscriptEntry[] | undefined>;
}

const STAY = "They stay the agent's answers: voice samples and the meeting's learning do not use them.";

interface Selection {
    records: Map<string, MeetingRecord>;
    rows: RelayedRow[];
    receipt: RelayedResult;
    invalid: boolean;
}

/** Resolve every reference before asking or adopting any row. Report an existing adoption without applying it again. */
async function selectRows({
    groups,
    store,
    client,
}: Pick<ConfirmationOptions, "groups" | "store" | "client">): Promise<Selection> {
    const rows: RelayedRow[] = [];
    const records = new Map<string, MeetingRecord>();
    const receipt: RelayedResult = { adopted: [], left: [], skipped: [] };
    let invalid = false;
    for (const group of groups) {
        const record = store.resolve(group.meeting);
        if (!record) {
            receipt.skipped.push(
                ...group.items.map((item) => ({ meeting: group.meeting, item, reason: "no such meeting" }))
            );
            invalid = true;
            continue;
        }
        records.set(record.id, record);
        const { entries } = await client.call("journal.read", { meeting: record.id });
        for (const ref of group.items) {
            const item = record.items.find((each) => each.id === itemIdOf(record, ref));
            if (!item) {
                receipt.skipped.push({ meeting: record.id, item: ref, reason: `there is no item "${ref}"` });
                invalid = true;
                continue;
            }
            const decision = item.decision;
            if (decision?.actor?.kind === "request" && decision.actor.relayedBy && decision.token) {
                const existing = receipt.adopted.find((a) => a.meeting === record.id && a.token === decision.token);
                const label = item.kind === "question" ? questionLabel(record, item.id) : item.id;
                if (!existing) {
                    receipt.adopted.push({ meeting: record.id, items: [label], token: decision.token });
                } else if (!existing.items.includes(label)) {
                    existing.items.push(label);
                }
                continue;
            }
            const found = relayedOf({ record, ref, entries });
            if ("skip" in found) {
                receipt.skipped.push({ meeting: record.id, item: ref, reason: found.skip });
                continue;
            }
            const { row } = found;
            // Undo restores the original agent token. An old accepted request must never silently override that Undo.
            if (
                entries.some(
                    (entry) =>
                        entry.actor.kind === "request" &&
                        "replaces" in entry.action &&
                        entry.action.replaces === row.entry.token &&
                        entry.changes.some((change) => change.id === row.item)
                )
            ) {
                receipt.skipped.push({
                    meeting: record.id,
                    item: ref,
                    reason: "The earlier confirmation was undone. The agent's answer stays.",
                });
                continue;
            }
            const { action } = row.entry;
            if (action.kind === "answer" && !showsAnswer(requestRow(row, record), action.answer)) {
                // Ticking a row that cuts the answer would be refused afterwards, so it is never offered.
                receipt.skipped.push({
                    meeting: record.id,
                    item: ref,
                    reason: "The answer is too long to show whole in a confirmation window. The agent's answer stays.",
                });
                continue;
            }
            if (!rows.some((other) => other.meeting.id === record.id && other.item === row.item)) {
                rows.push(row);
            }
        }
    }
    return { rows, records, receipt, invalid };
}

function rowKey(row: RelayedRow): string {
    return relayedRowId(row.meeting.id, row.item, row.entry.token);
}

/** Reject an unrelated request that copied a row id but showed a different decision. */
function showsCurrentRow(view: RequestView, row: RelayedRow, record: MeetingRecord): boolean {
    const expected = requestRow(row, record);
    const shown = view.request.rows?.find((item) => item.id === expected.id);
    return (
        view.request.buttons?.confirm === CONFIRM_AS_MINE &&
        shown?.title === expected.title &&
        shown?.quote === expected.quote &&
        shown?.detail === expected.detail
    );
}

/** Only an explicit tick in the dedicated window can trigger a write from the detached presenter.
 * The Meetings service checks the saved request and replacement token again under its normal decision path. */
export async function recordRelayedClick(options: {
    id: string;
    requests: Pick<RequestJournal, "get">;
    store: MeetingStore;
    client: Pick<MeetingsClient, "call">;
}): Promise<RelayedResult | undefined> {
    const { id, requests, store, client } = options;
    const view = requests.get(id);
    if (
        view?.outcome.status !== "done" ||
        view.outcome.method !== "click" ||
        view.outcome.via !== "app-window" ||
        !view.outcome.picked?.length
    ) {
        return;
    }
    const shown = view.request.rows ?? [];
    const ids = shown.map((row) => row.id).sort();
    const family = `relayed:${sha256Json(ids)}`;
    if (
        (view.id !== family && !(view.id.startsWith(`${family}:`) && /^\d+$/.test(view.id.slice(family.length + 1)))) ||
        new Set(ids).size !== ids.length
    ) {
        return;
    }
    const picked = new Set(view.outcome.picked);
    const groups = new Map<string, string[]>();
    for (const row of shown) {
        if (!picked.has(row.id)) {
            continue;
        }
        const [meeting, item, token, ...rest] = row.id.split("/");
        if (!meeting || !item || !token || rest.length || meeting.startsWith(".") || meeting === "last") {
            return;
        }
        groups.set(meeting, [...(groups.get(meeting) ?? []), item]);
    }
    const selected = await selectRows({
        groups: Array.from(groups, ([meeting, items]) => ({ meeting, items })),
        store,
        client,
    });
    const rows = selected.rows.filter(
        (row) => picked.has(rowKey(row)) && showsCurrentRow(view, row, selected.records.get(row.meeting.id)!)
    );
    if (!rows.length) {
        return;
    }
    return adoptTicked({
        rows,
        client,
        request: view.request,
        picked: view.outcome.picked,
        skipped: selected.receipt.skipped,
        stay: STAY,
    });
}

/** Requests are indexed by the entire batch. A retry may name a different batch, so match the exact decision token too. */
async function recoverRows(
    rows: RelayedRow[],
    requests: RelayedRequests,
    options: ConfirmationOptions,
    records: Map<string, MeetingRecord>,
    receipt: RelayedResult
): Promise<RelayedRow[]> {
    const latest = new Map<string, RequestView>();
    const wanted = new Set(rows.map(rowKey));
    const family = relayedRequestId(rows);
    for (const view of requests.list?.() ?? []) {
        // A withdrawn batch and its replacement can have the same timestamp. A failed
        // delivery never has an answer and cannot mask a valid decision or an active window.
        if (!view.id.startsWith("relayed:") || !["pending", "declined", "done"].includes(view.outcome.status)) {
            continue;
        }
        for (const row of view.request.rows ?? []) {
            if (wanted.has(row.id)) {
                latest.set(row.id, view);
            }
        }
    }
    const accepted = new Map<RequestView, RelayedRow[]>();
    const remaining: RelayedRow[] = [];
    for (const row of rows) {
        const view = latest.get(rowKey(row));
        if (view?.outcome.status === "done") {
            if (showsCurrentRow(view, row, records.get(row.meeting.id)!)) {
                accepted.set(view, [...(accepted.get(view) ?? []), row]);
            } else {
                receipt.skipped.push({
                    meeting: row.meeting.id,
                    item: row.label,
                    reason: "The window showed a different decision. Nothing was adopted.",
                });
            }
        } else if (
            view?.outcome.status === "pending" &&
            !view.id.startsWith(family) &&
            (Date.now() - Date.parse(view.request.createdAt) < RELAYED_WINDOW_START_MS ||
                !(await requests.claim(view.id, async () => undefined)).claimed)
        ) {
            receipt.request = view.id;
            receipt.instructions = stopped("info", [
                `A confirmation window already includes ${row.label} (request ${view.id}).`,
            ]);
        } else if (view?.outcome.status === "declined" && !options.askAgain && !view.id.startsWith(family)) {
            receipt.left.push({ meeting: row.meeting.id, item: row.label });
        } else {
            remaining.push(row);
        }
    }
    for (const [view, selected] of accepted) {
        const result = await adoptTicked({
            rows: selected,
            client: options.client,
            request: view.request,
            picked: view.outcome.picked,
            skipped: receipt.skipped,
            stay: STAY,
        });
        receipt.request = view.id;
        receipt.adopted.push(...result.adopted);
        receipt.left.push(...result.left);
    }
    return remaining;
}

/** Combine only unpresented, current rows from the same chat and meeting. A superseded window loses
 * its authority even when its presenter is already on screen. Never withdraw an unrelated request. */
async function batchRows(
    options: ConfirmationOptions,
    requests: RelayedRequests,
    rows: RelayedRow[]
): Promise<RelayedRow[]> {
    const first = rows[0]!;
    const meeting = first.meeting.id;
    const merged = new Map(rows.map((row) => [row.item, row]));
    const sameChat = (row: RelayedRow) =>
        Boolean(first.relayer.session) &&
        row.relayer.session === first.relayer.session &&
        row.relayer.harness === first.relayer.harness;
    for (const view of requests.pending?.() ?? []) {
        const shown = view.request.rows;
        if (
            !view.id.startsWith("relayed:") ||
            view.request.buttons?.confirm !== CONFIRM_AS_MINE ||
            !shown?.length ||
            !shown.every((row) => row.id.startsWith(`${meeting}/`))
        ) {
            continue;
        }
        const replacing = shown.some((row) =>
            rows.some(
                (fresh) =>
                    "replaces" in fresh.entry.action &&
                    fresh.entry.action.replaces &&
                    row.id === relayedRowId(meeting, fresh.item, fresh.entry.action.replaces)
            )
        );
        if (
            !replacing &&
            (!first.relayer.session || Date.now() - Date.parse(view.request.createdAt) >= RELAYED_WINDOW_START_MS)
        ) {
            continue;
        }
        const items = shown.map((row) => row.id.split("/")[1]!);
        const current = await selectRows({ ...options, groups: [{ meeting, items }] });
        const carry = current.rows.filter(
            (row) => !merged.has(row.item) && sameChat(row) && showsCurrentRow(view, row, current.records.get(meeting)!)
        );
        if (carry.length + merged.size > 40 || (!replacing && carry.length !== shown.length)) {
            continue;
        }
        // A replacement may subsume a row from an older window. Keep every other row or leave the request alone.
        if (replacing && items.some((item) => !merged.has(item) && !carry.some((row) => row.item === item))) {
            continue;
        }
        if (replacing) {
            await requests.withdraw(view.id);
        } else {
            const claim = await requests.claim(view.id, (current) => requests.withdraw(current.id));
            if (!claim.claimed) {
                continue;
            }
        }
        if (requests.get(view.id)?.state === "withdrawn") {
            for (const row of carry) {
                merged.set(row.item, row);
            }
        }
    }
    return [...merged.values()];
}

/** Serialize only the short posting step, never a person's time in the window. */
export async function confirmRelayed(options: ConfirmationOptions): Promise<RelayedResult> {
    const group = options.groups.length === 1 ? options.groups[0] : undefined;
    if (options.fresh && group) {
        const record = options.store.resolve(group.meeting);
        if (record) {
            return withQueuedFileLock(join(options.store.folder(record.id), ".relay-post.lock"), () =>
                confirmSelection(options)
            );
        }
    }
    return confirmSelection(options);
}

/** A rerun reports prior adoptions, recovers missed clicks, and asks only for outstanding decisions. */
async function confirmSelection(options: ConfirmationOptions): Promise<RelayedResult> {
    const { rows, receipt, records, invalid } = await selectRows(options);
    const { skipped } = receipt;
    const reasons = () => skipped.map((skip) => `${skip.meeting} ${skip.item}: ${skip.reason}`);
    if (invalid) {
        const lead = rows.length
            ? "Check the item list. Nothing changed."
            : "No answer an agent relayed is left to confirm. Check the item list.";
        return { ...receipt, instructions: stopped("error", [lead, ...reasons()]) };
    }
    if (!rows.length && !receipt.adopted.length) {
        return {
            ...receipt,
            instructions: stopped("info", [
                "No answer an agent relayed is left to confirm; nothing changed.",
                ...reasons(),
            ]),
        };
    }
    if (rows.length && !options.gt && sandboxInstalled()) {
        return {
            ...receipt,
            instructions: stopped("error", [
                `This run uses the sandbox home ${env.tools.getHome()}, so no confirmation window reached the user. ${STAY}`,
            ]),
        };
    }
    const requests =
        options.requests ??
        (await import("@genesiscz/utils/genesis-tools/areas/person/journal")).createRequestJournal();
    const remaining = !rows.length
        ? []
        : options.fresh && records.size === 1
          ? await batchRows(options, requests, rows)
          : await recoverRows(rows, requests, options, records, receipt);
    if (!remaining.length) {
        const notes = reasons();
        if (receipt.left.length) {
            notes.push(
                `The user left out ${receipt.left.map((row) => `${row.meeting} ${row.item}`).join(", ")}. ${STAY} Do not ask again unless the user tells you to.`
            );
        }
        if (notes.length) {
            receipt.instructions = { text: notes.join("\n"), severity: "warning", stop: false };
        }
        return receipt;
    }
    if (remaining.length > 40) {
        throw new Error(`One window holds at most 40 answers; ${remaining.length} were named. Confirm them in parts.`);
    }
    const result = await askRows(options, remaining, records, requests, skipped);
    result.adopted.unshift(...receipt.adopted);
    result.left.unshift(...receipt.left);
    return result;
}

async function askRows(
    options: ConfirmationOptions,
    rows: RelayedRow[],
    records: Map<string, MeetingRecord>,
    requests: RelayedRequests,
    skipped: RelayedSkip[]
): Promise<RelayedResult> {
    const { store, client, rerun } = options;
    const stay = STAY;
    const skippedLines = skipped.map((skip) => `${skip.meeting} ${skip.item}: ${skip.reason}`);
    const read = options.transcript ?? ((record: MeetingRecord) => meetingLines(store, record));
    const lines = new Map(
        await Promise.all(
            [...records.values()].map(async (record) => {
                const entries = await read(record);
                return [record.id, entries ? new TranscriptLines(entries) : undefined] as const;
            })
        )
    );
    const fresh = relayedRequest(rows, records, relayedPlays(rows, records, lines));
    const { noticeInputSchema } = await import("@genesiscz/utils/genesis-tools/areas/person/request");
    // What a window shows, apart from its id: a stored request reads back through the same schema.
    const rendering = (input: NoticeInput): string | null => {
        const parsed = noticeInputSchema.safeParse({ ...input, id: fresh.id });
        return parsed.success ? sha256Json(parsed.data) : null;
    };
    const current = rendering(fresh);
    const prior = await priorAttempt({
        requests,
        family: fresh.id,
        renders: (posted) => rendering(posted) === current,
        askAgain: options.askAgain === true,
    });
    const these = rows.length === 1 ? "this answer is" : `these ${rows.length} answers are`;
    const waiting = (id: string, lead: string[]): RelayedResult => ({
        request: id,
        adopted: [],
        left: [],
        skipped,
        instructions: stopped("info", [
            ...lead,
            "Ask the user to answer that window; each row has its quote and a Play button.",
            `The window records ticked answers. Check the receipt or recover an interrupted save with: ${rerun}`,
            `The answer so far: ${toolCommand("genesis-tools", "request", "show", id)}`,
            ...skippedLines,
        ]),
    });
    const declined = (id: string): RelayedResult => ({
        request: id,
        adopted: [],
        left: [],
        skipped,
        instructions: stopped("error", [
            `The user answered ${NOT_NOW} (request ${id}). ${stay}`,
            "Do not ask again for these answers unless the user tells you to.",
            `When the user asks for the window again, run: ${options.rerunAskingAgain}`,
        ]),
    });

    if (prior.kind === "answered") {
        const { view } = prior;
        return adoptTicked({ rows, client, request: view.request, picked: view.outcome.picked, skipped, stay });
    }

    if (prior.kind === "declined") {
        return declined(prior.view.id);
    }

    if (prior.kind === "waiting") {
        return waiting(prior.view.id, [
            `A confirmation window still asks the user whether ${these} theirs (request ${prior.view.id}). Nothing changed yet.`,
        ]);
    }

    const request: NoticeInput = { ...fresh, id: relayedAttemptId(fresh.id, prior.attempt) };
    let outcome: Awaited<ReturnType<RelayedConfirmDoor["person"]["confirm"]>>;

    try {
        const gt = options.gt ?? (await import("@genesiscz/utils/genesis-tools")).gt;
        outcome = await gt.person.confirm(request);
    } catch (error) {
        logger.warn({ error, request: request.id }, "relayed answers: the confirmation request could not be posted");
        return {
            request: request.id,
            adopted: [],
            left: [],
            skipped,
            instructions: stopped("error", [
                ...prior.why,
                `The confirmation request could not be posted (${errorText(error)}). ${stay}`,
            ]),
        };
    }

    if (outcome.status === "unreachable") {
        const why = outcome.manual ?? outcome.skipped.map((skip) => skip.reason).join("; ");
        return {
            request: request.id,
            adopted: [],
            left: [],
            skipped,
            instructions: stopped("error", [
                ...prior.why,
                `No confirmation window could reach the user (${why}). ${stay}`,
            ]),
        };
    }

    const answer = outcome.value;

    if (answer.status === "pending") {
        return waiting(request.id, [
            ...prior.why,
            `${prior.why.length ? "A new" : "A"} confirmation window asks the user now whether ${these} theirs (request ${request.id}). Nothing changed yet.`,
        ]);
    }

    if (answer.status === "declined") {
        return declined(request.id);
    }

    if (answer.status !== "done") {
        return {
            request: request.id,
            adopted: [],
            left: [],
            skipped,
            instructions: stopped("error", [
                `The request ended ${answer.status}${answer.reason ? `: ${answer.reason}` : ""} (request ${request.id}). ${stay}`,
                `It ended without the user's answer, so it does not stop a new window: when the user can answer one, run the same command again: ${rerun}`,
            ]),
        };
    }

    return adoptTicked({ rows, client, request, picked: answer.picked, skipped, stay });
}

/** Who may name the user in a decision: the actor of a request the user answered with this row ticked. */
/** What `relayedActor` needs of a stored request. */
type Ratification = { id: string; rows?: RequestRow[]; status: string; picked?: string[]; via?: string | null };

export function ratificationOf(view: RequestView): Ratification {
    const { id, request, outcome } = view;
    return { id, rows: request.rows, status: outcome.status, picked: outcome.picked, via: outcome.via ?? null };
}

/** The requests of `ids` as the request journal holds them: the proof a relayed answer in a decision journal needs. */
export function storedRatifications(ids: Iterable<string>): Map<string, Ratification> {
    const wanted = [...new Set(ids)];
    const requests = wanted.length ? createRequestJournal() : undefined;
    return new Map(
        wanted.flatMap((id) => {
            const view = requests?.get(id);
            return view ? [[id, ratificationOf(view)] as const] : [];
        })
    );
}

export function relayedActor(options: {
    request: Ratification | null;
    meeting: string;
    items: readonly string[];
    earlier: JournalReadEntry | undefined;
    action: DecisionAction;
}): DecisionActor {
    const { request, meeting, items, earlier, action } = options;

    if (request?.status !== "done") {
        throw new Error(
            `The user has not confirmed request ${request?.id ?? "(none)"}, so the decision cannot name the user.`
        );
    }

    if (earlier?.actor.kind !== "agent" || !("replaces" in action) || action.replaces !== earlier.token) {
        throw new Error("A confirmed relay decides again the agent's own entry: give its token as replaces.");
    }

    const expected = adoptionAction(earlier, [...items]);

    if (sha256Json(expected) !== sha256Json(action)) {
        throw new Error(
            "A confirmed relay must decide exactly what the agent decided; the user confirmed that answer."
        );
    }

    // Only a relay window this code rendered counts: another request could carry the row id with other words.
    if (
        request.via === "request-list" ||
        request.via === "notification" ||
        (request.via === "app-window" && !request.picked)
    ) {
        throw new Error(
            "Dismissing a notice does not confirm the relayed answers. Open the answer window to confirm them."
        );
    }

    if (!request.id.startsWith("relayed:")) {
        throw new Error(`Request ${request.id} is not a relay confirmation, so it cannot name the user.`);
    }

    const stored = new Map((request.rows ?? []).map((row) => [row.id, row]));
    const picked = new Set(request.picked ?? stored.keys());
    const quote = relayedQuote(earlier)?.slice(0, 2000);
    const answer = earlier.action.kind === "answer" ? earlier.action.answer : null;

    for (const item of items) {
        const id = relayedRowId(meeting, item, earlier.token);
        const row = stored.get(id);

        if (!row || !picked.has(id)) {
            throw new Error(`The user did not confirm ${item} in request ${request.id}.`);
        }

        // The row the user ticked must show the relayed words and the whole answer, as `requestRow` renders them.
        if (row.quote !== quote || (answer !== null && !showsAnswer(row, answer))) {
            throw new Error(`Request ${request.id} did not show the relayed decision of ${item} to the user.`);
        }
    }

    return { kind: "request", request: request.id, via: request.via ?? null, relayedBy: earlier.actor };
}
