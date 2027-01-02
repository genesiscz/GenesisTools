/**
 * The only reader and writer of `~/.genesis-tools/ai/consent.json`: per tool and kind of work, the yes a person gave
 * to use AI accounts, a "not now", and a question still open. Account ids only, never a name.
 *
 * A file that does not parse, or is newer than this code, counts as no yes and is never written over.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import { SafeJSON } from "@genesiscz/utils/json";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { removeSendsFile, sendsPathOf } from "./sends-file";
import { type AiUse, endOf, HOW_LONG, type HowLong } from "./types";

const VERSION = 1;

/**
 * The lengths a released program knows. It refuses the whole file for any other `howLong`, so a newer length goes
 * into `span`, and `howLong` holds "today": `until` says the real end either way.
 */
const FIRST_HOW_LONG = ["once", "1h", "2h", "4h", "8h", "today", "always"] as const;

const yesSchema = z.looseObject({
    id: z.string(),
    accounts: z.array(z.string()),
    howLong: z.enum(FIRST_HOW_LONG),
    /** A length outside `FIRST_HOW_LONG`. Read through {@link howLongOfYes}. */
    span: z.string().optional(),
    /** The model picked for an account that offered several, by account id. Absent: the default of the use. */
    models: z.record(z.string(), z.string()).optional(),
    givenAt: z.string(),
    until: z.string().nullable(),
    capUsd: z.number().nullable(),
    via: z.string(),
    /** The one run of a "once". */
    takenBy: z.string().nullable(),
    /** What a "once" was given for ({@link sendsKeyOf}). Absent: an older program saved it, and no run takes it. */
    sends: z.string().optional(),
});
export type Yes = z.infer<typeof yesSchema>;

const useSchema = z.looseObject({
    title: z.string(),
    yes: yesSchema.nullable(),
    /** Binds an agent and the background only. */
    no: z.looseObject({ at: z.string(), until: z.string().nullable() }).nullable(),
    /** Asked and not answered yet. */
    open: z.looseObject({ request: z.string(), at: z.string(), sends: z.string().optional() }).nullable(),
    /** When a person last took the answers back: a run that still holds an older yes stops there. */
    takenBackAt: z.string().optional(),
});
export type UseEntry = z.infer<typeof useSchema>;

const toolSchema = z.looseObject({
    title: z.string(),
    /** The order of the turn, and the ticks of the next question. */
    pool: z.array(z.string()),
    /** The kinds of account the tool can use, as its own door offered them last. Absent: not said yet. */
    providers: z.array(z.string()).optional(),
    uses: z.record(z.string(), useSchema),
});
export type ToolEntry = z.infer<typeof toolSchema>;

const noticeAfterSchema = z.enum(["each-run", "background", "off"]);
export type NoticeAfter = z.infer<typeof noticeAfterSchema>;

const fileSchema = z.looseObject({
    version: z.literal(VERSION),
    notice: z.looseObject({ after: noticeAfterSchema }),
    tools: z.record(z.string(), toolSchema),
});
export type ConsentFile = z.infer<typeof fileSchema>;

export class ConsentUnreadable extends Error {
    constructor(
        readonly path: string,
        reason: string
    ) {
        super(`The saved answers about AI accounts cannot be read (${reason}): ${path}`);
        this.name = "ConsentUnreadable";
    }
}

/** The question of an answer is gone: it was taken back, answered already, or a newer one stands. */
export class QuestionGone extends Error {
    constructor() {
        super("The question about the AI account was withdrawn.");
        this.name = "QuestionGone";
    }
}

export type UseState =
    | { kind: "yes"; yes: Yes }
    | { kind: "no"; until: string }
    | { kind: "open"; request: string; at: string }
    | { kind: "none"; over: boolean };

export function consentPath(): string {
    return aiDataDir("consent.json");
}

function emptyFile(): ConsentFile {
    return { version: VERSION, notice: { after: "each-run" }, tools: {} };
}

/** A missing file is empty; one that does not parse or is from a newer version throws {@link ConsentUnreadable}. */
export function readConsent(path = consentPath()): ConsentFile {
    if (!existsSync(path)) {
        return emptyFile();
    }

    let raw: unknown;
    try {
        raw = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
    } catch (error) {
        throw new ConsentUnreadable(path, error instanceof Error ? error.message : String(error));
    }

    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) {
        throw new ConsentUnreadable(path, "an unexpected shape or a newer version");
    }

    return parsed.data;
}

function hasEnded(yes: Yes, now: Date): boolean {
    return yes.until !== null && Date.parse(yes.until) <= now.getTime();
}

/** A yes that still holds: not past its end, with an account, and a "once" no run took yet. */
function isLive(yes: Yes, now: Date): boolean {
    return !hasEnded(yes, now) && yes.accounts.length > 0 && !(yes.howLong === "once" && yes.takenBy !== null);
}

/**
 * The yes that a run holds still counts: not past its end, and not taken back since it was given. A newer yes, which
 * another run got, takes the place of this one in the file and leaves the run alone.
 */
export function stillHolds(entry: UseEntry | undefined, held: Yes, now: Date): boolean {
    if (!entry?.yes || hasEnded(held, now)) {
        return false;
    }

    return !entry.takenBackAt || Date.parse(entry.takenBackAt) < Date.parse(held.givenAt);
}

/** A "once" is for what its question showed; a yes with a length is for the whole use. */
export function isFor(yes: Yes, sends: string): boolean {
    return yes.howLong !== "once" || yes.sends === sends;
}

/** With `sends`, a "once" that was given for something else is passed over, as if nobody had given it. */
export function stateOf(file: ConsentFile, tool: string, use: string, now: Date, sends?: string): UseState {
    const entry = file.tools[tool]?.uses[use];
    const yes = entry?.yes ?? null;
    const isOver = yes !== null && !isLive(yes, now);
    if (yes && !isOver && (sends === undefined || isFor(yes, sends))) {
        return { kind: "yes", yes };
    }

    if (entry?.no?.until && Date.parse(entry.no.until) > now.getTime()) {
        return { kind: "no", until: entry.no.until };
    }

    if (entry?.open) {
        return { kind: "open", request: entry.open.request, at: entry.open.at };
    }

    return { kind: "none", over: isOver };
}

export { endOf };

/** The length the person chose. */
export function howLongOfYes(yes: Yes): HowLong {
    return HOW_LONG.find((entry) => entry === yes.span) ?? yes.howLong;
}

function savedHowLong(howLong: HowLong): Pick<Yes, "howLong" | "span"> {
    const first = FIRST_HOW_LONG.find((entry) => entry === howLong);
    return first ? { howLong: first } : { howLong: "today", span: howLong };
}

/** Every write: read under the lock, change, write whole. An unreadable file throws before anything is written. */
async function change<T>(work: (file: ConsentFile) => T): Promise<T> {
    const path = consentPath();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return withFileLock(`${path}.lock`, async () => {
        const file = readConsent(path);
        const result = work(file);
        atomicWriteFileSync(path, `${SafeJSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
        return result;
    });
}

/** What a tool says of itself where it opens: its name and the kinds of account it takes. */
export type ToolDoor = Pick<AiUse, "toolTitle" | "offers">;

function toolEntry(file: ConsentFile, tool: string, door?: ToolDoor): ToolEntry {
    file.tools[tool] ??= { title: tool, pool: [], uses: {} };
    const entry = file.tools[tool];
    if (door) {
        entry.title = door.toolTitle;
        entry.providers = [...new Set(door.offers.map((offer) => offer.provider))];
    }

    return entry;
}

function useEntry(file: ConsentFile, use: AiUse): UseEntry {
    const tool = toolEntry(file, use.tool, use);
    tool.uses[use.use] ??= { title: use.title, yes: null, no: null, open: null };
    tool.uses[use.use].title = use.title;
    return tool.uses[use.use];
}

/** `sends`: what the question shows, for a "once" that answers it. */
export async function saveOpen(use: AiUse, request: string, sends?: string): Promise<void> {
    await change((file) => {
        const entry = useEntry(file, use);
        // The answer to a question that is replaced no longer counts, so its text goes.
        if (entry.open && entry.open.request !== request) {
            removeSendsFile(sendsPathOf(entry.open.request));
        }

        entry.open = { request, at: new Date().toISOString(), ...(sends ? { sends } : {}) };
    });
}

/**
 * A yes replaces the old one and ticks its accounts for the next question; a "no" leaves a live yes as it is. With
 * `request`, the answer counts only while that question is the open one, else {@link QuestionGone} and nothing is written.
 */
export async function saveAnswer(
    use: AiUse,
    answer:
        | {
              yes: {
                  accounts: string[];
                  howLong: HowLong;
                  capUsd: number | null;
                  via: string;
                  at?: string;
                  models?: Record<string, string>;
              };
          }
        | { no: { until: string | null } },
    request?: string
): Promise<Yes | null> {
    return change((file) => {
        const entry = useEntry(file, use);
        if (request !== undefined && entry.open?.request !== request) {
            throw new QuestionGone();
        }

        const now = new Date();
        const shown = entry.open?.sends;
        entry.open = null;
        if ("no" in answer) {
            entry.no = { at: now.toISOString(), until: answer.no.until };
            return null;
        }

        const { accounts, howLong, capUsd, via, models } = answer.yes;
        // A late answer counts from when it was given, not from when it is read. A yes after a take back is always
        // the later one, also in the same millisecond or after the clock went back.
        const answeredAt = answer.yes.at ? Date.parse(answer.yes.at) : now.getTime();
        const takenBackAt = entry.takenBackAt ? Date.parse(entry.takenBackAt) : Number.NEGATIVE_INFINITY;
        const given = new Date(Math.max(answeredAt, takenBackAt + 1));
        const yes: Yes = {
            id: `yes_${randomBytes(4).toString("hex")}`,
            accounts: [...accounts],
            ...(models && Object.keys(models).length > 0 ? { models } : {}),
            ...savedHowLong(howLong),
            givenAt: given.toISOString(),
            until: endOf(howLong, given),
            capUsd,
            via,
            takenBy: null,
            ...(howLong === "once" && shown ? { sends: shown } : {}),
        };
        entry.yes = yes;
        entry.no = null;
        toolEntry(file, use.tool).pool = [...accounts];
        return yes;
    });
}

/** Marks a "once" as used by one run. False: another run has it, or that yes is gone. */
export async function takeOnce(yesId: string, run: string): Promise<boolean> {
    return change((file) => {
        for (const tool of Object.values(file.tools)) {
            for (const entry of Object.values(tool.uses)) {
                if (entry.yes?.id !== yesId) {
                    continue;
                }

                entry.yes.takenBy ??= run;
                return entry.yes.takenBy === run;
            }
        }

        return false;
    });
}

export interface TakenBack {
    use: string;
    accounts: string[];
    howLong: HowLong | null;
}

/** Removes each yes and each open question, so no late answer brings one back. A "no" stays. Returns what it took. */
export async function takeBack(tool: string, use?: string): Promise<TakenBack[]> {
    return change((file) => {
        const taken: TakenBack[] = [];
        for (const [name, entry] of Object.entries(file.tools[tool]?.uses ?? {})) {
            if ((use !== undefined && name !== use) || (!entry.yes && !entry.open)) {
                continue;
            }

            taken.push({
                use: name,
                accounts: entry.yes?.accounts ?? [],
                howLong: entry.yes ? howLongOfYes(entry.yes) : null,
            });
            if (entry.open) {
                removeSendsFile(sendsPathOf(entry.open.request));
            }

            entry.yes = null;
            entry.open = null;
            entry.takenBackAt = new Date().toISOString();
        }

        return taken;
    });
}

/** A yes whose money is spent. False: a newer yes stands in its place, and that one stays. */
export async function endYes(yesId: string): Promise<boolean> {
    return change((file) => {
        for (const tool of Object.values(file.tools)) {
            for (const entry of Object.values(tool.uses)) {
                if (entry.yes?.id === yesId) {
                    entry.yes = null;
                    return true;
                }
            }
        }

        return false;
    });
}

/** A person's word in the settings: it also replaces the accounts of the live answers of that tool. */
export async function setPool(tool: string, accounts: readonly string[], door?: ToolDoor): Promise<void> {
    await change((file) => {
        const entry = toolEntry(file, tool, door);
        const now = new Date();
        entry.pool = [...accounts];
        for (const use of Object.values(entry.uses)) {
            if (use.yes && isLive(use.yes, now)) {
                use.yes.accounts = [...accounts];
            }
        }
    });
}

export async function setNoticeAfter(after: NoticeAfter): Promise<void> {
    await change((file) => {
        file.notice.after = after;
    });
}
