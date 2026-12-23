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
import { finishedRunFiles, peopleShown } from "../diar/finished";
import { canonicalNames, truthOf, truthPart } from "../diar/ledger";
import type { LineResult } from "../diar/rehearsal";
import { replayOf } from "../diar/replay-copy";
import type { TruthLedger } from "../diar/types";
import { requireScratchHome } from "../scratch-home";

const { values: args } = parseArgs({
    options: { labels: { type: "string" }, work: { type: "string" }, skip: { type: "string" } },
});
requireScratchHome();
setBenchRoot(genesisToolsDirIn(homedir(), "benchmarks", "meetings"));
const store = new MeetingStore();
const canonical = canonicalNames(store.root);
const ledger = readJson<TruthLedger>(benchPath("truth", "ledger.json"));

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }) as T;
}

class Tally {
    right = 0;
    wrong = 0;
    blank = 0;
    count(shown: readonly string[], person: string) {
        const right = shown.every((name) => sameName(canonical(name), canonical(person)));
        this[shown.length === 0 ? "blank" : right ? "right" : "wrong"] += 1;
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

/** The state of each line's voice and of each voice, from the record a replay left behind. */
function replayStates(label: string, meeting: string) {
    const lines = new Map<number, string>();
    const voices = new Map<string, string>();
    const files = args.work
        ? readdirSync(args.work)
              .filter((name) => replayOf(name, label))
              .map((name) =>
                  join(genesisToolsDirIn(join(args.work!, name, "store"), "meetings"), meeting, "meeting.json")
              )
              .filter((file) => existsSync(file))
        : [];
    // A replay store also holds the other meetings as they are. Only a replayed one has findings.
    for (const item of files.flatMap((file) => readJson<Pick<MeetingRecord, "items">>(file).items)) {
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

    return { lines, voices };
}

for (const label of (args.labels ?? "").split(",").filter(Boolean)) {
    const total: Tallies = new Map();
    let questions = 0;
    out.log.info(`${label}: right/wrong/blank`);
    for (const file of finishedRunFiles(benchPath("finish", label))) {
        const meeting = file.replace(/\.json$/, "");
        if (args.skip && meeting.includes(args.skip)) {
            continue;
        }

        if (!existsSync(store.folder(meeting))) {
            throw new Error(
                `${label}: ${meeting} is not in this store, so the total would lack it (--skip leaves it out)`
            );
        }

        const run = readJson<{
            status: string;
            questions?: { total: number };
            lines: LineResult[];
            failed?: string;
        }>(benchPath("finish", label, file));
        if (run.failed) {
            throw new Error(`${label}: ${meeting} failed (${run.failed}), so all its lines would count as blank`);
        }

        const record = store.read(meeting);
        const owner = record?.participants.find((person) => person.self)?.name;
        const states = replayStates(label, meeting);
        const own: Tallies = new Map();
        const known = truthOf(ledger, meeting);
        for (const name of ["ear", "record"] as const) {
            const truth = truthPart(known, name);
            const roster = [...(record?.participants.map((person) => person.name) ?? []), ...truth.values()];
            for (const [index, person] of truth) {
                const shown = peopleShown(run.lines[index], roster, canonical);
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
