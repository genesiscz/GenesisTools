/**
 * Gives the answers of a listening page to the meetings store: the names a person heard, and the saved voice samples
 * that they heard them on.
 *
 *   bun scripts/benchmarks/meetings/diar/apply-voices.ts <export.json>... [--apply]
 *
 * Without `--apply` it prints what it would do and writes nothing. With it, a person has to run it in their own
 * terminal: an answer that an agent gives does not count as heard (`heardSamples`), so an agent's run is refused.
 *
 * An export is `{ check: "room-truth-v1", answers: [{ meeting, line, from, to, answer }] }`; of two exports that name
 * one line the later argument wins. Per answer:
 * - a person: the line gets that name (`assign`), with the saved samples of exactly these seconds as heard. A sample
 *   of another owner moves to the person first.
 * - `several`: the line says that several voices speak on it and shows no name (`assign` with `several`), and its
 *   sample is refused for everybody.
 * - `someone-else`: the line gets "not this person" for every name that it shows or would show next, with or without a
 *   saved sample, and its sample is refused for its owner. A name that a person decided stays, and the command lists it.
 * - `cannot-tell`: nothing.
 * An answer that the store holds already changes nothing, so a run that stopped can be started again. A line that now
 * shows another name than such an answer is listed and left as it is: a later decision gave it that name.
 * An answer about a `room` clip touches only a microphone sample, one about a `call` clip only a call sample. The page
 * writes `unknown` when it played both sides together, so such an answer is about the samples of both. An answer without
 * a side (an older export) touches no sample: the person can have heard the other side in these seconds.
 *
 * Before the first write it copies the voice library and the record and journal of every meeting that it names to
 * `<genesis-tools>/backups/meetings/<time>-heard-voices/` (a correction also takes back suggestions in other meetings;
 * those have an Undo of their own in `undo.sh`). After every step it writes `undo.sh` there: the commands
 * that take the steps back, the last step first.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { MeetingStore, SEVERAL_VOICES } from "@genesiscz/utils/meetings/record";
import type { SampleId, VoiceOwner } from "@genesiscz/utils/meetings/voice-library";
import { shellQuote } from "@genesiscz/utils/shell/quote";
import { z } from "zod";
import type { DecisionAction } from "../../../../src/meetings/lib/decision-actions";
import { callerActor } from "../../../../src/meetings/lib/decision-journal";
import { samePerson } from "../../../../src/meetings/lib/engine/learning/heard-voice";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { type LineRefusals, lineRefusals } from "../../../../src/meetings/lib/refused-names";
import { type MeetingsClient, withMeetingsClient } from "../../../../src/meetings/lib/service/client";
import { localCompletionSource } from "../../../../src/meetings/lib/sources";
import { backupVoiceState } from "../../../../src/meetings/lib/voice-backup";
import { SEVERAL, SOMEONE_ELSE } from "./ledger";

const exportSchema = z.object({
    check: z.literal("room-truth-v1"),
    answers: z.array(
        z.object({
            meeting: z.string(),
            line: z.number(),
            from: z.number(),
            to: z.number(),
            answer: z.string(),
            /** `room`, `call`, or `unknown` for a clip of both sides. Exports before 2026-12-22 have none. */
            side: z.string().optional(),
        })
    ),
});
type Answer = z.infer<typeof exportSchema>["answers"][number];

const CANNOT_TELL = "cannot-tell";
/** The page keeps the seconds of a sample as they are, so only the rounding of a number may differ. */
const SAME_SEC = 0.01;

const SEATS_HEARD = new Map<string | undefined, ReadonlyArray<"mic" | "call">>([
    ["room", ["mic"]],
    ["call", ["call"]],
    ["unknown", ["mic", "call"]],
]);

/**
 * The saved samples of an answer's seconds. `saved`: those the person heard, which the answer may change. `matched` has
 * the samples of both sides when the answer does not say its side, and then `saved` is empty.
 */
export function samplesOfAnswer<T extends { meeting: string; seat: "mic" | "call"; fromSec: number; toSec: number }>(
    samples: readonly T[],
    answer: { meeting: string; from: number; to: number; side?: string }
): { saved: T[]; matched: T[] } {
    const timed = samples.filter(
        (sample) =>
            sample.meeting === answer.meeting &&
            Math.abs(sample.fromSec - answer.from) < SAME_SEC &&
            Math.abs(sample.toSec - answer.to) < SAME_SEC
    );
    const seats = SEATS_HEARD.get(answer.side);
    if (!seats) {
        return { saved: [], matched: timed };
    }

    const saved = timed.filter((sample) => seats.includes(sample.seat));
    return { saved, matched: saved };
}

/** The names a meeting shows on an answered line now, when one of them is not the answered person. */
export function otherNamesOnLine(
    entries: ReadonlyArray<{ sourceIndex?: number; speaker: string }>,
    answer: { line: number; answer: string },
    same: (a: string, b: string) => boolean
): string[] {
    const shown = entries.filter((entry) => entry.sourceIndex === answer.line).map((entry) => entry.speaker);
    return [...new Set(shown.filter((name) => !same(name, answer.answer)))];
}

/** `undo.sh`. It names the home it was made for, or the undo of a run on a copy would change the real store. */
export function undoScript(commands: readonly string[], home: string | undefined): string {
    const bind = home ? [`export GENESIS_TOOLS_HOME=${shellQuote(home)}`] : [];
    return `#!/bin/bash\n${[...bind, ...commands].join("\n")}\n`;
}

interface Naming {
    meeting: string;
    /** Absent: several voices speak on these lines. */
    person?: string;
    lines: Array<{ atSec: number; line: number }>;
    samples: SampleId[];
}
type Correction = { id: SampleId; from: VoiceOwner; answer: Answer } & (
    | { kind: "move"; to: VoiceOwner }
    | { kind: "reject"; reason: "several-voices" | "wrong-person" }
);

async function apply(client: MeetingsClient, answers: readonly Answer[], write: boolean): Promise<void> {
    const store = new MeetingStore();
    const same = samePerson(new PeopleBook({ storage: store.storage }).read().merges);
    const list = async () => {
        const { people } = await client.call("voices.list", { scope: { kind: "all" } });
        return people.flatMap((row) => row.samples);
    };
    const samples = await list();
    const owners = samples.map((sample) => sample.owner);
    const ownerOf = (name: string): VoiceOwner => owners.find((one) => same(one.name, name)) ?? { name };
    const corrections: Correction[] = [];
    const namings = new Map<string, Naming>();
    const someoneElse = new Map<string, number[]>();
    let known = 0;
    const nameLine = (answer: Answer, person: string | undefined, heard: SampleId[]) => {
        const key = `${answer.meeting}\n${person ?? SEVERAL}`;
        const naming = namings.get(key) ?? { meeting: answer.meeting, person, lines: [], samples: [] };
        naming.lines.push({ atSec: answer.from, line: answer.line });
        naming.samples.push(...heard);
        namings.set(key, naming);
    };

    const shown = new Map<string, Array<{ sourceIndex?: number; speaker: string }>>();
    const overruled: string[] = [];
    for (const answer of answers) {
        const { saved, matched } = samplesOfAnswer(samples, answer);
        if (matched.length > saved.length) {
            out.println(`${answer.meeting} ${answer.from}s: the answer does not say its side, so no sample changes`);
        }

        if (answer.answer === SEVERAL || answer.answer === SOMEONE_ELSE) {
            const reason = answer.answer === SEVERAL ? "several-voices" : "wrong-person";
            corrections.push(
                ...saved.map(({ id, owner }) => ({ kind: "reject", id, from: owner, reason, answer }) as const)
            );

            if (answer.answer === SEVERAL) {
                nameLine(answer, undefined, []);
            } else {
                someoneElse.set(answer.meeting, [...(someoneElse.get(answer.meeting) ?? []), answer.line]);
            }
            continue;
        }

        const isHeard = (sample: (typeof samples)[number]) => sample.heard && same(sample.owner.name, answer.answer);
        const heard = saved.filter((sample) => !isHeard(sample));
        if (matched.length > 0 && matched.every(isHeard)) {
            let entries = shown.get(answer.meeting);
            if (!entries) {
                entries = (await client.call("meeting.transcript", { ref: answer.meeting })).entries;
                shown.set(answer.meeting, entries);
            }

            const others = otherNamesOnLine(entries, answer, same);
            if (others.length) {
                overruled.push(
                    `${answer.meeting} ${answer.from}s: you heard ${answer.answer}, the line shows ${others.join(", ")}`
                );
            } else {
                known++;
            }
            continue;
        }

        const to = ownerOf(answer.answer);
        corrections.push(
            ...heard
                .filter((sample) => !same(sample.owner.name, answer.answer))
                .map(({ id, owner }) => ({ kind: "move", id, from: owner, to, answer }) as const)
        );
        nameLine(
            answer,
            answer.answer,
            heard.map((sample) => sample.id)
        );
    }

    const counted = (rows: typeof samples) => ({
        samples: rows.length,
        doubtful: rows.filter((row) => row.otherLine || row.soundsLike).length,
        heard: rows.filter((row) => row.heard).length,
    });
    const action = ({ person, lines, samples }: Naming) => ({
        kind: "assign" as const,
        ...(person === undefined ? { several: true as const } : { person }),
        lines,
        ...(samples.length > 0 ? { samples } : {}),
    });

    for (const step of corrections) {
        const what = step.kind === "move" ? `move to ${step.to.name}` : `refuse (${step.reason})`;
        out.println(`${step.answer.meeting} ${step.answer.from}s, a sample of ${step.from.name}: ${what}`);
    }

    const named = ({ person = SEVERAL_VOICES }: Naming) => person;

    for (const naming of namings.values()) {
        out.println(
            `${naming.meeting}: ${named(naming)} on ${naming.lines.length} lines, ${naming.samples.length} saved samples heard`
        );
    }

    const refusals = new Map<string, LineRefusals>();
    for (const [meeting, lines] of someoneElse) {
        const record = store.read(meeting);
        if (!record) {
            throw new Error(`No meeting ${meeting}`);
        }

        const opened = OpenedMeeting.of(store, record, await localCompletionSource(record, store));
        const plan = lineRefusals(record, (await opened.meeting()).transcript, lines);
        refusals.set(meeting, plan);
        const names = plan.items.length + plan.findings.length;
        out.println(`${meeting}: "not this person" for ${names} names on ${lines.length} lines`);
        overruled.push(
            ...plan.decided.map(
                ({ line, name }) => `${meeting} line ${line}: you heard someone else, ${name} is decided`
            )
        );
    }

    for (const text of overruled) {
        out.println(`NOT CHANGED ${text}`);
    }

    if (!write) {
        for (const naming of namings.values()) {
            const { meeting } = naming;
            const plan = await client.call("decision.plan", { meeting, action: action(naming) });
            for (const text of [...plan.skipped.map((skip) => skip.reason), ...(plan.warnings ?? [])]) {
                out.println(`  ${meeting}, ${named(naming)}: ${text}`);
            }
        }
        out.println(SafeJSON.stringify({ answers: answers.length, known, library: counted(samples) }));
        out.println("Nothing was written. Add --apply to do this.");
        return;
    }

    const backup = backupVoiceState({ store, meetings: answers.map((answer) => answer.meeting), name: "heard-voices" });

    const undo: string[] = [];
    const done = (command: string) => {
        undo.unshift(command);
        writeFileSync(
            join(backup, "undo.sh"),
            undoScript(undo, env.tools.hasExplicitHome() ? env.tools.getHome() : undefined),
            { mode: 0o700 }
        );
    };
    const failed: string[] = [];

    for (const step of corrections) {
        const result =
            step.kind === "move"
                ? await client.call("voices.move", { id: step.id, to: step.to })
                : await client.call("voices.reject", { id: step.id, reason: step.reason });
        if (result.status === "applied") {
            done(`tools meetings voices undo ${result.token}`);
        } else {
            failed.push(`${step.answer.meeting} ${step.answer.from}s: ${"reason" in result ? result.reason : "?"}`);
        }
    }

    for (const naming of namings.values()) {
        const { meeting } = naming;
        const result = await client.call("decision.apply", {
            meeting,
            action: action(naming),
            reason: "I named these voices by ear on a listening page",
        });
        if (result.entry) {
            done(`tools meetings reopen ${meeting} --token ${result.entry.token}`);
        }
        failed.push(...result.skipped.map((skip) => `${meeting}, ${named(naming)}: ${skip.reason}`));
    }

    for (const [meeting, { items, findings }] of refusals) {
        const decide = async (action: DecisionAction) => {
            const result = await client.call("decision.apply", {
                meeting,
                action,
                reason: "I heard somebody else on a listening page",
            });
            if (result.entry) {
                done(`tools meetings reopen ${meeting} --token ${result.entry.token}`);
            }
            failed.push(...result.skipped.map((skip) => `${meeting}, not this person: ${skip.reason}`));
            return result.entry?.changes.flatMap(({ id, before }) => (before ? [] : [id])) ?? [];
        };
        const added = findings.length > 0 ? await decide({ kind: "add", findings, allowDuplicates: true }) : [];
        if (items.length + added.length > 0) {
            await decide({ kind: "reject", items: [...items, ...added] });
        }
    }

    for (const text of failed) {
        out.println(`NOT DONE ${text}`);
    }

    out.println(SafeJSON.stringify({ before: counted(samples), after: counted(await list()), notDone: failed.length }));
    out.println(`Backup and undo: ${backup}`);
}

if (import.meta.main) {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { apply: { type: "boolean", default: false } },
    });
    if (positionals.length === 0) {
        throw new Error("Give at least one export of a listening page.");
    }

    if (values.apply && callerActor().kind !== "cli") {
        throw new Error(
            "Only a person can say what they heard. Run this command in your own terminal, not in an agent."
        );
    }

    const answers = [
        ...new Map(
            positionals
                .flatMap((file) => exportSchema.parse(SafeJSON.parse(readFileSync(file, "utf8"))).answers)
                .map((answer) => [`${answer.meeting}\n${answer.line}`, answer] as const)
        ).values(),
    ].filter((answer) => answer.answer !== CANNOT_TELL);
    await withMeetingsClient((client) => apply(client, answers, values.apply));
}
