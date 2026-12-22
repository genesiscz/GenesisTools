import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { execTool } from "@genesiscz/utils/cli/tools";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";

const REMOVE_TIMEOUT_MS = 120_000;

/** What tells a finish who may be in the meeting. A recording that nobody described has none of it. */
export function bareRecord(record: MeetingRecord): MeetingRecord {
    return {
        ...record,
        project: undefined,
        seats: undefined,
        participants: [],
        attendance: undefined,
        calendar: undefined,
        platform: undefined,
        labels: [],
    };
}

/**
 * The provider's copy of a recording outside a call: no roster, no calendar, nobody shown speaking, and numbers for the
 * speakers it named. The user's own name stays, as the provider knows it in 14 of 26 real recordings without a project.
 */
export function bareSource(input: { meeting: SourceMeeting; evidence?: MeetingEvidence | null }): {
    meeting: SourceMeeting;
    evidence?: MeetingEvidence | null;
} {
    const { meeting, evidence } = input;
    const selves = new Set([
        ...(evidence?.selfName ? [evidence.selfName] : []),
        ...meeting.participants.flatMap((person) => (person.self ? [person.name] : [])),
    ]);
    const numbers = new Map<string, string>();
    const label = (name: string) => {
        if (selves.has(name)) {
            return name;
        }

        const known = numbers.get(name) ?? `Speaker ${numbers.size + 1}`;
        numbers.set(name, known);
        return known;
    };
    return {
        meeting: {
            ...meeting,
            participants: meeting.participants.filter((person) => person.self),
            observations: [],
            calendar: undefined,
            transcript: meeting.transcript.map((line) => ({
                ...line,
                speaker: label(line.speaker),
                suggestedSpeaker: undefined,
            })),
            speakers: meeting.speakers.map((person) => ({ ...person, name: label(person.name) })),
        },
        evidence: evidence && {
            ...evidence,
            platform: undefined,
            speaking: [],
            participants: evidence.participants?.filter((person) => person.self),
        },
    };
}

/** Deletes a replay copy through `tools rm`, with the user's own trash and rules, not those of the scratch home. */
export async function removeReplayCopy(replay: string): Promise<void> {
    const result = await execTool(["rm", "--now", replay], {
        env: { GENESIS_TOOLS_HOME: homedir() },
        timeout: REMOVE_TIMEOUT_MS,
    });
    // `tools rm` can also file a request for the user and leave the folder: only its absence proves the removal.
    if (existsSync(replay)) {
        throw new Error(result.stderr || result.stdout || `tools rm exited ${result.exitCode}`);
    }
}

/**
 * What happens to the copy of a store after its replay: removed when the result is saved, kept when the run failed or
 * the caller asked for it. A copy costs the disk several GB as the finish writes into it. A clean-up that fails is
 * reported and never fails the run, whose result is already saved.
 */
export async function settleReplayCopy(input: {
    replay: string;
    /** The result file is written and says that the run did not fail. */
    saved: boolean;
    keep: boolean;
    remove?: (replay: string) => Promise<void>;
}): Promise<{ removed: boolean; text: string }> {
    const { replay, saved, keep, remove = removeReplayCopy } = input;
    if (!saved) {
        return { removed: false, text: `the run failed, its replay copy stays: ${replay}` };
    }

    if (keep) {
        return { removed: false, text: `replay copy kept (--keep-replay): ${replay}` };
    }

    try {
        await remove(replay);
        return { removed: true, text: "result saved, replay copy removed" };
    } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return { removed: false, text: `result saved, but its replay copy could not be removed (${why}): ${replay}` };
    }
}
