import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { sha256Json } from "@genesiscz/utils/hash";
import { meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore, meetingItemSchema } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";
import { DecisionJournal } from "../../../src/meetings/lib/decision-journal";
import {
    compareObservations,
    type ExpectedChange,
    exercise,
    legacyDriver,
    type Observation,
} from "../../../src/meetings/lib/testing/behavior-driver";
import { checkDocumentOutput } from "../../../src/meetings/lib/testing/document-checks";
import { ordinary } from "../../../src/meetings/lib/testing/scenarios";
import { correctTranscript } from "../../../src/meetings/lib/transcript-corrections";
import { readArchive, readJson } from "./regression-inputs";

interface Prediction {
    id: string;
    answer: string;
    named: string | null;
    choices: { person: string; score?: number }[];
}
export function classifyTargets(rows: Prediction[]) {
    const counts = {
        namedCorrect: 0,
        namedWrong: 0,
        firstChoiceCorrect: 0,
        offeredOnly: 0,
        unofferedReview: 0,
        abstained: 0,
    };
    if (new Set(rows.map((r) => r.id)).size !== rows.length) {
        throw new Error("duplicate target");
    }
    for (const { answer, named, choices } of rows) {
        const names = choices.map((c) => c.person);
        if (!answer || named === "" || new Set(names).size !== names.length || (named !== null && choices.length)) {
            throw new Error("ambiguous response");
        }
        const best = Math.max(...choices.map((c) => c.score ?? -1));
        const leaders = choices.filter((c) => (c.score ?? -1) === best);
        if (named !== null) {
            counts[named === answer ? "namedCorrect" : "namedWrong"]++;
        } else if (leaders.length === 1 && leaders[0]?.person === answer) {
            counts.firstChoiceCorrect++;
        } else if (names.includes(answer)) {
            counts.offeredOnly++;
        } else {
            counts[choices.length ? "unofferedReview" : "abstained"]++;
        }
    }
    const named = counts.namedCorrect + counts.namedWrong;
    return {
        counts,
        eligible: rows.length,
        denominator: sha256Json(rows.map((r) => [r.id, r.answer])),
        wrongPerNamed: named ? counts.namedWrong / named : null,
        wrongPerTotal: rows.length ? counts.namedWrong / rows.length : null,
        withheld: rows.length - named,
    };
}

export function scoreSynthetic(result: Observation) {
    const answers = ["Alex Elm", "Robin Vale"];
    assert.equal(result.lines.length, answers.length);
    const truth = classifyTargets(
        result.lines.map((line, i) => ({
            id: sha256Json(line.key),
            answer: answers[i]!,
            named: ["confirmed", "supported"].includes(line.disposition) ? line.name : null,
            choices: ["confirmed", "supported"].includes(line.disposition)
                ? []
                : line.choices.map((person) => ({ person })),
        }))
    );
    return {
        ...truth,
        questions: result.questions.length,
        questionsPerHour: result.questions.length * 180,
        samples: result.samples.length,
        receipts: result.receipts.length,
        document: result.document,
        spans: result.lines.map((l) => [l.from, l.to]),
        overlap: "unavailable",
        listeningSeconds: "unavailable",
        repairTime: "unavailable",
        unsupportedOwners: "unavailable",
    };
}

export async function mutationChecks() {
    const { preview, reopened } = await exercise(legacyDriver, ordinary);
    const clean = {
        observation: reopened,
        markdown: "Due 2026-02-02.\n## Uncertainties\n- Who owns it? (question q1, 00:01)",
        visible: ["q1"],
    };
    const check = (input: typeof clean) => {
        const issues = compareObservations({ before: reopened, after: input.observation, phase: "reopened" });
        const doc = checkDocumentOutput({
            markdown: input.markdown,
            allowedDates: ["2026-02-02"],
            consequentialQuestions: [{ id: "q1", text: "Who owns it?" }],
            visibleQuestionIds: input.visible,
        });
        return [...issues, ...doc.map((d) => d.kind)];
    };
    assert.deepEqual(check(clean), []);
    assert.equal(scoreSynthetic(reopened).counts.namedCorrect, 2);
    const checks: string[] = [];
    for (const [name, mutate, issue] of [
        [
            "swapped",
            (o: typeof clean) => {
                const [a, b] = o.observation.lines;
                [a!.name, b!.name] = [b!.name, a!.name];
            },
            "line 0 name",
        ],
        [
            "abstain",
            (o: typeof clean) => {
                for (const l of o.observation.lines) {
                    l.name = null;
                    l.disposition = "unknown";
                }
            },
            "line 1 disposition",
        ],
        [
            "owner",
            (o: typeof clean) => {
                o.observation.lines[1]!.name = o.observation.lines[0]!.name;
            },
            "line 1 name",
        ],
        [
            "truncated",
            (o: typeof clean) => {
                o.observation.lines[0]!.to = 7;
            },
            "line 0 to",
        ],
        [
            "silent",
            (o: typeof clean) => {
                o.visible = [];
                o.markdown = "Due 2026-02-02.";
            },
            "hidden-consequential-question",
        ],
        [
            "invented date",
            (o: typeof clean) => {
                o.markdown += " Due 2030-01-01.";
            },
            "unexpected-date",
        ],
    ] as const) {
        const changed = structuredClone(clean);
        mutate(changed);
        assert.ok(
            check(changed).some((failure) => failure.includes(issue)),
            name
        );
        checks.push(name);
    }
    const enrolled = structuredClone(preview);
    enrolled.samples.push({
        id: "vs_phantom",
        source: { rootMeeting: "one", lineKey: "first", recordingKey: "source" },
        owner: { name: "Alex Elm" },
        fromSec: 0,
        toSec: 10,
    });
    assert.deepEqual(compareObservations({ before: preview, after: enrolled, phase: "preview" }), ["preview samples"]);
    checks.push("enrolled on preview");
    const allowance: ExpectedChange = {
        phase: "reopened",
        subject: reopened.lines[0]!.key,
        field: "score",
        old: 0.95,
        desired: 0.8,
        reason: "One altered fixture coefficient",
        requirement: "first seat only",
        independentEvidence: ["fixture-spec"],
    };
    const after = structuredClone(reopened);
    after.lines[0]!.score = 0.8;
    const compare = () => compareObservations({ before: reopened, after, phase: "reopened", allowed: [allowance] });
    assert.deepEqual(compare(), []);
    after.lines[1]!.score = 0.8;
    assert.match(compare().join(), /line 1 score/);
    return checks;
}

const transcript = z.object({
    entries: z
        .object({
            id: z.string(),
            startSec: z.number(),
            endSec: z.number(),
            text: z.string(),
            speaker: z.string(),
            band: z.string().optional(),
        })
        .array()
        .min(1),
});
// Redacted journal rehearsal. No text, contact record, sound, library or
// provider reference is copied from the original. Only inspected time spans.
async function replayAnswers(rows: { id: string; startSec: number; endSec: number; speaker: string }[]) {
    if (
        !homedir().split("/").at(-1)?.startsWith("answer-replay-") ||
        env.tools.getHome() !== join(homedir(), "store")
    ) {
        throw new Error("answer rehearsal requires a fresh answer-replay-* home and a nested store");
    }
    const store = new MeetingStore(new Storage(`behavior-${crypto.randomUUID()}`));
    const transcriptRows = rows.map(({ id, startSec, endSec }, i) => ({
        id,
        startSec,
        endSec,
        text: "Sample sentence.",
        speaker: `Speaker ${i + 1}`,
    }));
    const start = "2026-02-02T10:00:00.000Z";
    const record = await store.create(
        { title: "Answer replay", start, createdBy: "new", project: "example" },
        { command: "test", change: "fixture" }
    );
    const names = new Map(rows.map(({ speaker }, i) => [speaker, `Listener ${i + 1}`]));
    await store.update(record.id, { command: "test", change: "addressed ranges" }, (draft) => {
        draft.items = transcriptRows.map((r, i) =>
            meetingItemSchema.parse({
                kind: "speaker-range",
                id: `i${i + 1}`,
                label: r.speaker,
                fromSec: r.startSec,
                toSec: r.startSec,
                status: "suggested",
                suggestedAt: start,
                rules: [],
                speaker: "Proposed Example",
                evidence: { transcriptLine: i, endSec: r.endSec },
            })
        );
    });
    const journal = new DecisionJournal({ store });
    const view = () =>
        correctTranscript({
            record: new MeetingStore(store.storage).read(record.id)!,
            transcript: transcriptRows,
            config: meetingsConfigSchema.parse({}),
            format: "json",
            withSuggested: true,
        }).entries;
    for (const [i, row] of rows.entries()) {
        const before = view();
        const action = { kind: "confirm" as const, items: [`i${i + 1}`], speaker: names.get(row.speaker)! };
        const { entry } = await journal.apply({ meeting: record.id, actor: { kind: "cli" }, action });
        assert.deepEqual(entry?.decided, action.items);
        const after = view();
        assert.equal(after[i]!.speaker, action.speaker);
        assert.equal(after[i]!.band, "confirmed");
        assert.deepEqual(
            before.filter((_, idx) => idx !== i),
            after.filter((_, idx) => idx !== i)
        );
    }
    assert.equal(journal.read(record.id).length, rows.length);
    return { confirmed: rows.length, unrelatedChanges: 0, capability: "redacted journal replay" };
}

export async function archiveComparison(file: string, answers?: string) {
    const { read, family, referenceFor } = await readArchive(file);
    const alternate = family === "soupis";
    const referenceType = alternate ? "transcript-three-pass.json" : "archived-reference-transcript";
    const reference = referenceFor(referenceType);
    const ref = transcript.parse(read(referenceType)).entries;
    const auto = transcript.parse(
        read(alternate ? "transcript-automatic.json" : "archived-auto-transcript-suggested")
    ).entries;
    const items = z
        .array(z.object({ kind: z.string() }))
        .parse(read(alternate ? "items-automatic.json" : "archived-auto-items"));
    const byId = new Map(auto.map((x) => [x.id, x]));
    if (byId.size !== auto.length || new Set(ref.map((x) => x.id)).size !== ref.length) {
        throw new Error("duplicate target");
    }
    const key = (r: { id: string; startSec: number; endSec: number }) => [r.id, r.startSec, r.endSec];
    const aligned = ref.flatMap((a) => {
        const b = byId.get(a.id);
        return b && b.startSec === a.startSec && b.endSec === a.endSec ? [{ a, b }] : [];
    });
    let listening:
        | {
              digest: string;
              direct: number;
              excluded: number;
              referenceDifferences: number;
              automaticDifferences: number;
              postAnswer: Awaited<ReturnType<typeof replayAnswers>>;
          }
        | undefined;
    if (answers) {
        const keyData = z
            .object({
                family: z.literal(family),
                reference: z.string(),
                enroll: z.literal(false),
                entries: z
                    .object({
                        id: z.string(),
                        startSec: z.number(),
                        endSec: z.number(),
                        speaker: z.string().min(1),
                        scope: z.enum(["direct", "multiple", "context", "phrase"]),
                    })
                    .array()
                    .min(1),
            })
            .parse(readJson(answers));
        assert.equal(keyData.reference, reference);
        assert.equal(new Set(keyData.entries.map((e) => e.id)).size, keyData.entries.length);
        const selected = keyData.entries.map((e) => {
            const pair = aligned.find((p) => p.a.id === e.id);
            assert.ok(pair);
            assert.deepEqual(key(pair.a), key(e));
            return { e, ...pair };
        });
        const direct = selected.filter((p) => p.e.scope === "direct");
        assert.ok(direct.length);
        listening = {
            digest: sha256Json(keyData),
            direct: direct.length,
            excluded: selected.length - direct.length,
            referenceDifferences: direct.filter((p) => p.e.speaker !== p.a.speaker).length,
            automaticDifferences: direct.filter((p) => p.e.speaker !== p.b.speaker).length,
            postAnswer: await replayAnswers(direct.map((p) => p.e)),
        };
    }
    return {
        family,
        listening,
        authority: "edited reference only",
        eligible: ref.length,
        automatic: auto.length,
        aligned: aligned.length,
        unscored: ref.length - aligned.length,
        extra: auto.length - aligned.length,
        targets: sha256Json(ref.map(key)),
        speakerStringDifferences: aligned.filter(({ a, b }) => a.speaker !== b.speaker).length,
        textDifferences: aligned.filter(({ a, b }) => a.text !== b.text).length,
        items: items.length,
        questions: items.filter((i) => i.kind === "question").length,
        open: aligned.filter(({ b }) => b.band === "open").length,
        accuracy: "unavailable",
    };
}
