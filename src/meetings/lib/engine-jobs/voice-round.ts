import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { idSchema, ownerSchema, type VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { otherMeetingsRun } from "./setting";

const { log } = logger.scoped("meetings-engine-jobs");

/**
 * How long nobody may answer or correct a voice before other meetings run again. In the owner's journals 98 % of the
 * gaps under an hour are shorter, and a wait of 15 minutes finds the same rounds (ADR 0123).
 */
export const QUIET_ROUND_MS = 10 * 60_000;
const LOCK_WAIT_MS = 10_000;

/** Changes that belong to no answered meeting: a sample that somebody moved, refused or added in the voice library. */
const LIBRARY = "";

const usableRowSchema = z.object({ id: idSchema, owner: ownerSchema });
/** A voice sample that may support a guess, and whose it is. No voice is saved here, only the name and the id. */
export type UsableRow = z.output<typeof usableRowSchema>;

const roundSchema = z.object({
    /** The first and the last change of the round. */
    since: z.string(),
    last: z.string(),
    /** Grows with every change. Two changes can carry one time, so the time does not say whether one was added. */
    revision: z.number().optional(),
    /** When each meeting was decided in last. */
    meetings: z.record(z.string(), z.string()),
    /** The meetings where guesses are open because their sample was corrected. A run makes them again. */
    emptied: z.array(z.string()).optional(),
    /** Meetings whose lines did not read when a voice changed. They run once the lines read. */
    unread: z.array(z.string()).optional(),
});
export type VoiceRound = z.output<typeof roundSchema>;

const stateSchema = z.object({
    version: z.literal(1),
    /** The usable samples when the engine looked last. The difference to those of today is what changed. */
    usable: z.array(usableRowSchema).optional(),
    /** Samples that counted at an earlier look and at none since, with the time of the first look without them. */
    stopped: z.record(z.string(), z.string()).optional(),
    round: roundSchema.optional(),
    /** Meetings of a closed round that lost guesses and got no run yet. The next round takes them over. */
    emptied: z.array(z.string()).optional(),
    /** The `unread` of a closed round, for the next one. */
    unread: z.array(z.string()).optional(),
    /** Meetings that have to compare a voice again after an answer elsewhere, and have no job for it yet. */
    owed: z.array(z.string()).optional(),
});
type State = z.output<typeof stateSchema>;

/** Why a meeting does not run again. The counts go to the log, so a person can see why nothing happened. */
export const LEFT_OUT = [
    "off",
    "answered-last",
    "copy",
    "nobody-compared",
    "nobody-changed-here",
    "all-decided",
    "voices-not-saved",
    "same-names",
    "shown-already",
    "lines-not-read",
] as const;
export type LeftOut = (typeof LEFT_OUT)[number];

export const voicePlanSchema = z.object({
    /** Newest meeting first, each with the sentence that its job shows. */
    meetings: z.array(z.object({ meeting: z.string(), reason: z.string() })),
    /** How many usable samples each person of the round had and has. */
    changed: z.array(z.object({ before: z.number(), after: z.number() })),
    left: z.partialRecord(z.enum(LEFT_OUT), z.number()),
    usable: z.array(usableRowSchema),
    /** The meetings whose lines did not read, so nothing is known about them yet. */
    unread: z.array(z.string()).optional(),
});
export type VoicePlan = z.output<typeof voicePlanSchema>;

/** How long the round still waits for one more change. */
export function roundQuietMs(round: Pick<VoiceRound, "last">, now: Date): number {
    return Math.max(0, Date.parse(round.last) + QUIET_ROUND_MS - now.getTime());
}

/**
 * Whether a round changed another meeting's evidence after somebody decided in this one. When not, the run after the
 * answers of this meeting already knew everything.
 */
export function changedAfter({ meetings }: VoiceRound, meeting: string): boolean {
    const own = meetings[meeting];
    return own === undefined || Object.entries(meetings).some(([other, at]) => other !== meeting && at > own);
}

/** The samples that counted at some look and not at this one. One that counts again is off the list. */
function stoppedBy({ usable = [], stopped = {} }: State, now: readonly UsableRow[], at: string): State["stopped"] {
    const counts = new Set<string>(now.map((row) => row.id));
    const all = { ...Object.fromEntries(usable.map((row) => [row.id, at])), ...stopped };
    return Object.fromEntries(Object.entries(all).filter(([id]) => !counts.has(id)));
}

/**
 * The changes of voice samples that no other meeting has heard of yet: `<genesis-tools>/meetings-cache/voice-round/`.
 * It is a file, because the terminal, the window's service and the daemon all change voices or look at them.
 */
export class VoiceRounds {
    readonly file: string;

    constructor(readonly dir = toolDataDir("meetings-cache", "voice-round")) {
        this.file = join(dir, "state.json");
    }

    read(): State {
        if (!existsSync(this.file)) {
            return { version: 1 };
        }

        try {
            return stateSchema.parse(SafeJSON.parse(readFileSync(this.file, "utf8"), { strict: true }));
        } catch (error) {
            log.warn({ error }, "the round of voice changes does not read; it starts empty");
            return { version: 1 };
        }
    }

    open(): VoiceRound | undefined {
        return this.read().round;
    }

    /**
     * Whether a sample that is gone now could support a guess, as far as the last look says. A sample that is newer than
     * that look, or no look at all, counts as one that could.
     */
    counted({ id, confirmedAt }: Pick<VoiceSample, "id" | "confirmedAt">): boolean {
        const { usable, round } = this.read();
        return (
            !usable ||
            usable.some((row) => row.id === id) ||
            (round !== undefined && Date.parse(confirmedAt) >= Date.parse(round.since))
        );
    }

    /**
     * Whether the guesses of a meeting can rest on a sample that the engine counted: it did at the last look, or the
     * meeting compared its voices last (`comparedAt`) before the first look that left the sample out.
     */
    supported(id: VoiceSample["id"], comparedAt: string | undefined, { usable, stopped } = this.read()): boolean {
        const left = stopped?.[id];
        return (
            usable?.some((row) => row.id === id) === true ||
            (left !== undefined && (comparedAt === undefined || Date.parse(comparedAt) < Date.parse(left)))
        );
    }

    async note(options: {
        meeting?: string;
        at: string;
        emptied?: readonly string[];
        restored?: readonly string[];
    }): Promise<void> {
        const { meeting = LIBRARY, at, restored = [] } = options;
        await this.change((state) => {
            const { since = at, last = at, revision = 0, meetings = {}, emptied = [] } = state.round ?? {};
            const { emptied: carried = [], unread: waiting = [], ...rest } = state;
            const unread = [...new Set([...waiting, ...(state.round?.unread ?? [])])];
            const still = [...carried, ...emptied].filter((one) => !restored.includes(one));
            const without = [...new Set([...still, ...(options.emptied ?? [])])];
            return {
                ...rest,
                round: {
                    since,
                    last: at > last ? at : last,
                    revision: revision + 1,
                    meetings: { ...meetings, [meeting]: at },
                    ...(without.length > 0 ? { emptied: without } : {}),
                    ...(unread.length > 0 ? { unread } : {}),
                },
            };
        });
    }

    /**
     * The engine looked at the round. One more change since then keeps it open, and only what is new counts next.
     * `unqueued`: meetings of `emptied` that got no job, so the next round has them. `unread`: what the look could not
     * read; without it, as after a failed look, the earlier list stays.
     */
    async close(
        round: VoiceRound,
        usable?: UsableRow[],
        { unqueued = [], unread }: { unqueued?: readonly string[]; unread?: readonly string[] } = {}
    ): Promise<void> {
        await this.change((state) => {
            const added =
                state.round && (state.round.revision !== round.revision || state.round.last !== round.last)
                    ? state.round
                    : undefined;
            // An open round holds its own `emptied`, which includes those of this one.
            const emptied = added ? [] : [...new Set([...(state.emptied ?? []), ...unqueued])];
            const waiting = [...(unread ?? (added ?? state.round)?.unread ?? state.unread ?? [])];
            const left = waiting.length > 0 ? waiting : undefined;
            const stopped = usable ? stoppedBy(state, usable, new Date().toISOString()) : state.stopped;
            return {
                version: 1,
                ...((usable ?? state.usable) ? { usable: usable ?? state.usable } : {}),
                ...(stopped && Object.keys(stopped).length > 0 ? { stopped } : {}),
                ...(added ? { round: { ...added, unread: left } } : {}),
                ...(emptied.length > 0 ? { emptied } : {}),
                ...(!added && left ? { unread: left } : {}),
                ...(state.owed ? { owed: state.owed } : {}),
            };
        });
    }

    owed(): string[] {
        return this.read().owed ?? [];
    }

    async owe(meetings: readonly string[]): Promise<void> {
        if (meetings.length > 0) {
            await this.change((state) => ({ ...state, owed: [...new Set([...(state.owed ?? []), ...meetings])] }));
        }
    }

    async paid(meeting: string): Promise<void> {
        await this.change(({ owed = [], ...state }) => {
            const left = owed.filter((one) => one !== meeting);
            return left.length > 0 ? { ...state, owed: left } : state;
        });
    }

    private async change(edit: (state: State) => State): Promise<void> {
        await withFileLock(
            join(this.dir, "state.lock"),
            async () => {
                atomicWriteFileSync(this.file, SafeJSON.stringify(edit(this.read()), { strict: true }), {
                    mode: 0o600,
                });
            },
            LOCK_WAIT_MS
        );
    }
}

/**
 * Says that the voice samples may have changed: a person said who speaks in `meeting`, or a sample was moved, refused,
 * removed or added. The service looks at it once nothing changed for ten minutes. Never throws: an answer or a
 * correction is saved whatever the engine does. False when the change is still not noted.
 */
export async function noteVoiceChange(options: {
    meeting?: string;
    at?: string;
    /** The meetings where a correction opened guesses, and those where its Undo put them back. */
    emptied?: readonly string[];
    restored?: readonly string[];
    config?: () => Promise<MeetingsConfig>;
    rounds?: VoiceRounds;
}): Promise<boolean> {
    try {
        const config = await (options.config?.() ?? new MeetingsConfigStore().read());

        if (otherMeetingsRun(config)) {
            await (options.rounds ?? new VoiceRounds()).note({
                ...(options.meeting === undefined ? {} : { meeting: options.meeting }),
                at: options.at ?? new Date().toISOString(),
                ...(options.emptied ? { emptied: options.emptied } : {}),
                ...(options.restored ? { restored: options.restored } : {}),
            });
        }

        return true;
    } catch (error) {
        log.warn({ error, meeting: options.meeting }, "a changed voice was not noted for the other meetings");
        return false;
    }
}
