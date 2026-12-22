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
 * - `several`: the sample is refused for everybody. `someone-else`: it is refused for its owner. The line keeps its
 *   name, and the command lists it.
 * - `cannot-tell`: nothing.
 * An answer that the store holds already changes nothing, so a run that stopped can be started again.
 *
 * Before the first write it copies the voice library and the record and journal of every meeting that it changes to
 * `<genesis-tools>/backups/meetings/<time>-heard-voices/`. After every step it writes `undo.sh` there: the commands
 * that take the steps back, the last step first.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { SampleId, VoiceOwner } from "@genesiscz/utils/meetings/voice-library";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { callerActor, JOURNAL_FILE } from "../../../../src/meetings/lib/decision-journal";
import { samePerson } from "../../../../src/meetings/lib/engine/learning/heard-voice";
import { withMeetingsClient } from "../../../../src/meetings/lib/service/client";
import { SEVERAL, SOMEONE_ELSE } from "./ledger";

const exportSchema = z.object({
    check: z.literal("room-truth-v1"),
    answers: z.array(
        z.object({ meeting: z.string(), line: z.number(), from: z.number(), to: z.number(), answer: z.string() })
    ),
});
type Answer = z.infer<typeof exportSchema>["answers"][number];

const CANNOT_TELL = "cannot-tell";
/** The page keeps the seconds of a sample as they are, so only the rounding of a number may differ. */
const SAME_SEC = 0.01;

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { apply: { type: "boolean", default: false } },
});

if (positionals.length === 0) {
    throw new Error("Give at least one export of a listening page.");
}

if (values.apply && callerActor().kind !== "cli") {
    throw new Error("Only a person can say what they heard. Run this command in your own terminal, not in an agent.");
}

const answers = [
    ...new Map(
        positionals
            .flatMap((file) => exportSchema.parse(SafeJSON.parse(readFileSync(file, "utf8"))).answers)
            .map((answer) => [`${answer.meeting}\n${answer.line}`, answer] as const)
    ).values(),
].filter((answer) => answer.answer !== CANNOT_TELL);

interface Naming {
    meeting: string;
    person: string;
    lines: Array<{ atSec: number; line: number }>;
    samples: SampleId[];
}
type Correction = { id: SampleId; from: VoiceOwner; answer: Answer } & (
    | { kind: "move"; to: VoiceOwner }
    | { kind: "reject"; reason: "several-voices" | "wrong-person" }
);

await withMeetingsClient(async (client) => {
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
    const keptNames: Answer[] = [];
    let known = 0;

    for (const answer of answers) {
        const saved = samples.filter(
            (sample) =>
                sample.meeting === answer.meeting &&
                Math.abs(sample.fromSec - answer.from) < SAME_SEC &&
                Math.abs(sample.toSec - answer.to) < SAME_SEC
        );

        if (answer.answer === SEVERAL || answer.answer === SOMEONE_ELSE) {
            const reason = answer.answer === SEVERAL ? "several-voices" : "wrong-person";
            corrections.push(
                ...saved.map(({ id, owner }) => ({ kind: "reject", id, from: owner, reason, answer }) as const)
            );
            keptNames.push(...(saved.length > 0 ? [answer] : []));
            continue;
        }

        const heard = saved.filter((sample) => !(sample.heard && same(sample.owner.name, answer.answer)));
        if (saved.length > 0 && heard.length === 0) {
            known++;
            continue;
        }

        const to = ownerOf(answer.answer);
        corrections.push(
            ...heard
                .filter((sample) => !same(sample.owner.name, answer.answer))
                .map(({ id, owner }) => ({ kind: "move", id, from: owner, to, answer }) as const)
        );
        const key = `${answer.meeting}\n${answer.answer}`;
        const naming = namings.get(key) ?? { meeting: answer.meeting, person: answer.answer, lines: [], samples: [] };
        naming.lines.push({ atSec: answer.from, line: answer.line });
        naming.samples.push(...heard.map((sample) => sample.id));
        namings.set(key, naming);
    }

    const counted = (rows: typeof samples) => ({
        samples: rows.length,
        doubtful: rows.filter((row) => row.otherLine || row.soundsLike).length,
        heard: rows.filter((row) => row.heard).length,
    });
    const action = ({ person, lines, samples }: Naming) => ({
        kind: "assign" as const,
        person,
        lines,
        ...(samples.length > 0 ? { samples } : {}),
    });

    for (const step of corrections) {
        const what = step.kind === "move" ? `move to ${step.to.name}` : `refuse (${step.reason})`;
        out.println(`${step.answer.meeting} ${step.answer.from}s, a sample of ${step.from.name}: ${what}`);
    }

    for (const naming of namings.values()) {
        out.println(
            `${naming.meeting}: ${naming.person} on ${naming.lines.length} lines, ${naming.samples.length} saved samples heard`
        );
    }

    if (!values.apply) {
        for (const { meeting, ...naming } of namings.values()) {
            const plan = await client.call("decision.plan", { meeting, action: action({ meeting, ...naming }) });
            for (const text of [...plan.skipped.map((skip) => skip.reason), ...(plan.warnings ?? [])]) {
                out.println(`  ${meeting}, ${naming.person}: ${text}`);
            }
        }
        out.println(SafeJSON.stringify({ answers: answers.length, known, library: counted(samples) }));
        out.println("Nothing was written. Add --apply to do this.");
        return;
    }

    const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
    const backup = genesisToolsDir("backups", "meetings", `${stamp}-heard-voices`);
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    const library = genesisToolsDir("meetings", "voice-library", "library.json");
    if (existsSync(library)) {
        copyFileSync(library, join(backup, "library.json"));
    }
    // A correction also takes back suggestions in other meetings; those have an Undo of their own in `undo.sh`.
    for (const meeting of new Set(answers.map((answer) => answer.meeting))) {
        for (const [file, name] of [
            [store.path(meeting), "record.json"],
            [join(store.folder(meeting), JOURNAL_FILE), JOURNAL_FILE],
        ] as const) {
            if (existsSync(file)) {
                mkdirSync(join(backup, meeting), { recursive: true, mode: 0o700 });
                copyFileSync(file, join(backup, meeting, name));
            }
        }
    }

    const undo: string[] = [];
    const done = (command: string) => {
        undo.unshift(command);
        writeFileSync(join(backup, "undo.sh"), `#!/bin/bash\n${undo.join("\n")}\n`, { mode: 0o700 });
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
        failed.push(...result.skipped.map((skip) => `${meeting}, ${naming.person}: ${skip.reason}`));
    }

    for (const text of failed) {
        out.println(`NOT DONE ${text}`);
    }

    for (const { meeting, from, answer } of keptNames) {
        out.println(`The line keeps its name: ${meeting} ${from}s (you heard: ${answer})`);
    }
    out.println(SafeJSON.stringify({ before: counted(samples), after: counted(await list()), notDone: failed.length }));
    out.println(`Backup and undo: ${backup}`);
});
