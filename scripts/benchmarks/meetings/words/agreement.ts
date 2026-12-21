#!/usr/bin/env bun
/**
 * What a blind finish shows for the lines whose speaker is known, split by the state of the line's voice (`agreed`,
 * `voice-only`, `words-only`, `conflict`, `neither`). Reads the runs of `../diar/finish.ts run` and prints counts only.
 * `ear` (a person heard the line on a listening page) and `record` (an answer in the meeting's record) are two numbers:
 * an answer in the record often named a whole stretch without a hearing of each line. A guess counts as the name it
 * shows, and a numbered voice (`Person 1`) counts as blank.
 *
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/words/agreement.ts \
 *       --labels <run>[,<run>...] [--work <the --scratch of those runs>] [--skip <meeting id part>]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { voiceFindingOf } from "../../../../src/meetings/lib/engine/words/finding";
import { benchPath, setBenchRoot } from "../diar/corpus";
import { canonicalNames, truthOf } from "../diar/ledger";
import { requireScratchHome } from "../diar/own";
import type { LineResult } from "../diar/rehearsal";
import type { TruthLedger } from "../diar/types";

const { values: args } = parseArgs({
    options: { labels: { type: "string" }, work: { type: "string" }, skip: { type: "string" } },
});
requireScratchHome();
setBenchRoot(genesisToolsDirIn(homedir(), "benchmarks", "meetings"));
const store = new MeetingStore();
const canonical = canonicalNames(store.root);
const ledger = readJson<TruthLedger>(benchPath("truth", "ledger.json"));
const TRUTHS: Readonly<Record<string, readonly string[]>> = { ear: ["page", "listening"], record: ["record"] };

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as T;
}

class Tally {
    right = 0;
    wrong = 0;
    blank = 0;
    count(shown: string | undefined, person: string) {
        this[shown === undefined ? "blank" : sameName(canonical(shown), canonical(person)) ? "right" : "wrong"] += 1;
    }
    add(other: Tally) {
        this.right += other.right;
        this.wrong += other.wrong;
        this.blank += other.blank;
    }
    toString() {
        return `${this.right}/${this.wrong}/${this.blank}`;
    }
}

type Tallies = Map<string, Tally>;

function tallyOf(tallies: Tallies, key: string): Tally {
    const found = tallies.get(key) ?? new Tally();
    tallies.set(key, found);
    return found;
}

/** The person a line shows, a guess included; nothing for a source label, `Person 1` or no name. */
function personShown(line: LineResult | undefined, roster: readonly string[]): string | undefined {
    const shown = line?.shown;
    const name = shown ? (/^\[(.+?)(?:: \d+ %)?\]$/.exec(shown)?.[1] ?? shown) : undefined;
    return name && roster.some((person) => sameName(canonical(person), canonical(name))) ? name : undefined;
}

/** The state of each line's voice and of each voice, from the record the replay left behind. */
function replayStates(label: string, meeting: string) {
    const lines = new Map<number, string>();
    const voices = new Map<string, string>();
    const folders = args.work
        ? readdirSync(args.work).filter((name) => name.startsWith(`meeting-replay-${label}-`))
        : [];
    for (const folder of folders) {
        const root = genesisToolsDirIn(join(args.work!, folder, "store"), "meetings");
        const index = Number(folder.slice(folder.lastIndexOf("-") + 1));
        if (readJson<{ meetings: string[] }>(benchPath("finish", label, "run.json")).meetings[index] !== meeting) {
            continue;
        }

        for (const item of readJson<Pick<MeetingRecord, "items">>(join(root, meeting, "meeting.json")).items) {
            const finding = voiceFindingOf(item.evidence);
            const line = item.evidence?.transcriptLine;
            if (item.kind !== "speaker-range" || !finding || item.status === "rejected") {
                continue;
            }

            voices.set(String(item.evidence?.voiceGroup), finding.state);
            if (typeof line === "number") {
                lines.set(line, finding.state);
            }
        }
    }

    return { lines, voices };
}

for (const label of (args.labels ?? "").split(",").filter(Boolean)) {
    const total: Tallies = new Map();
    let questions = 0;
    out.log.info(`${label}: right/wrong/blank`);
    for (const file of readdirSync(benchPath("finish", label)).sort()) {
        const meeting = file.replace(/\.json$/, "");
        if (!/^\d{4}-/.test(file) || (args.skip && meeting.includes(args.skip)) || !existsSync(store.folder(meeting))) {
            continue;
        }

        const run = readJson<{ status: string; questions?: { total: number }; lines: LineResult[] }>(
            benchPath("finish", label, file)
        );
        const record = store.read(meeting);
        const owner = record?.participants.find((person) => person.self)?.name;
        const states = replayStates(label, meeting);
        const own: Tallies = new Map();
        for (const [name, sources] of Object.entries(TRUTHS)) {
            const truth = truthOf(
                { ...ledger, lines: ledger.lines.filter((row) => sources.includes(row.source)) },
                meeting
            );
            const roster = [...(record?.participants.map((person) => person.name) ?? []), ...truth.values()];
            for (const [index, person] of truth) {
                const shown = personShown(run.lines[index], roster);
                tallyOf(own, name).count(shown, person);
                if (!owner || !sameName(canonical(owner), canonical(person))) {
                    tallyOf(own, `${name} not the owner`).count(shown, person);
                }

                const state = states.lines.get(index);
                if (args.work) {
                    tallyOf(own, `${name} in ${state ?? "no voice"}`).count(shown, person);
                }
            }
        }

        const byState = new Map<string, number>();
        for (const state of states.voices.values()) {
            byState.set(state, (byState.get(state) ?? 0) + 1);
        }

        questions += run.questions?.total ?? 0;
        const text = [...own].map(([key, tally]) => `${key} ${tally}`).join(", ");
        const voices = [...byState].map(([state, count]) => `${count} ${state}`).join(", ");
        out.log.info(
            `  ${meeting.slice(0, 16)} ${run.status}: questions ${run.questions?.total ?? "?"}; ${voices ? `voices ${voices}; ` : ""}${text}`
        );
        for (const [key, tally] of own) {
            tallyOf(total, key).add(tally);
        }
    }

    out.log.info(`  total: questions ${questions}; ${[...total].map(([key, tally]) => `${key} ${tally}`).join(", ")}`);
}
