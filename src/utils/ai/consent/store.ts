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
import { type AiUse, HOW_LONG, type HowLong } from "./types";

const VERSION = 1;
const HOUR_MS = 3_600_000;
/** A "just this once" that nobody took yet: a late answer to the question holds this long. */
const ONCE_HOURS = 24;

const yesSchema = z.looseObject({
    id: z.string(),
    accounts: z.array(z.string()),
    howLong: z.enum(HOW_LONG),
    givenAt: z.string(),
    until: z.string().nullable(),
    capUsd: z.number().nullable(),
    via: z.string(),
    /** The one run of a "once". */
    takenBy: z.string().nullable(),
});
export type Yes = z.infer<typeof yesSchema>;

const useSchema = z.looseObject({
    title: z.string(),
    yes: yesSchema.nullable(),
    /** Binds an agent and the background only. */
    no: z.looseObject({ at: z.string(), until: z.string().nullable() }).nullable(),
    /** Asked and not answered yet. */
    open: z.looseObject({ request: z.string(), at: z.string() }).nullable(),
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

/** A yes that still holds: not past its end, with an account, and a "once" no run took yet. */
function isLive(yes: Yes, now: Date): boolean {
    const ended = yes.until !== null && Date.parse(yes.until) <= now.getTime();
    return !ended && yes.accounts.length > 0 && !(yes.howLong === "once" && yes.takenBy !== null);
}

export function stateOf(file: ConsentFile, tool: string, use: string, now: Date): UseState {
    const entry = file.tools[tool]?.uses[use];
    if (entry?.yes && isLive(entry.yes, now)) {
        return { kind: "yes", yes: entry.yes };
    }

    if (entry?.no?.until && Date.parse(entry.no.until) > now.getTime()) {
        return { kind: "no", until: entry.no.until };
    }

    if (entry?.open) {
        return { kind: "open", request: entry.open.request, at: entry.open.at };
    }

    return { kind: "none", over: Boolean(entry?.yes) };
}

/** When a yes of this length ends; null = never. "today" ends at the next local midnight. */
export function endOf(howLong: HowLong, now: Date): string | null {
    if (howLong === "always") {
        return null;
    }

    if (howLong === "today") {
        return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).toISOString();
    }

    const hours = howLong === "once" ? ONCE_HOURS : Number.parseInt(howLong, 10);
    return new Date(now.getTime() + hours * HOUR_MS).toISOString();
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

export async function saveOpen(use: AiUse, request: string): Promise<void> {
    await change((file) => {
        useEntry(file, use).open = { request, at: new Date().toISOString() };
    });
}

/** A yes replaces the old one and ticks its accounts for the next question; a "no" leaves a live yes as it is. */
export async function saveAnswer(
    use: AiUse,
    answer:
        | { yes: { accounts: string[]; howLong: HowLong; capUsd: number | null; via: string; at?: string } }
        | { no: { until: string | null } }
): Promise<Yes | null> {
    return change((file) => {
        const entry = useEntry(file, use);
        const now = new Date();
        entry.open = null;
        if ("no" in answer) {
            entry.no = { at: now.toISOString(), until: answer.no.until };
            return null;
        }

        const { accounts, howLong, capUsd, via } = answer.yes;
        // A late answer counts from when it was given, not from when it is read.
        const given = answer.yes.at ? new Date(answer.yes.at) : now;
        const yes: Yes = {
            id: `yes_${randomBytes(4).toString("hex")}`,
            accounts: [...accounts],
            howLong,
            givenAt: given.toISOString(),
            until: endOf(howLong, given),
            capUsd,
            via,
            takenBy: null,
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

/** Removes each yes and each open question, so no late answer brings one back. A "no" stays. Returns how many. */
export async function takeBack(tool: string, use?: string): Promise<number> {
    return change((file) => {
        let taken = 0;
        for (const [name, entry] of Object.entries(file.tools[tool]?.uses ?? {})) {
            if ((use !== undefined && name !== use) || (!entry.yes && !entry.open)) {
                continue;
            }

            entry.yes = null;
            entry.open = null;
            taken += 1;
        }

        return taken;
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
