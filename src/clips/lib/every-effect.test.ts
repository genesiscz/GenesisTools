import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { applyOp, type EditOp, type EditProject, wholeProject } from "@genesiscz/utils/recording-editor/project";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { takeSeconds } from "./audience/voice-takes";
import { ClipEffect } from "./clip-effect";
import { clockAfter, withoutClock } from "./clock";
import { EFFECTS } from "./director";
import { madeItems, removeOps } from "./edit-takes";
import type { Fact } from "./facts";
import { OWNERS_LOOK } from "./look";
import type { EffectParam, ParamOption, ParamValue, ParamValues } from "./params";
import { looksOf, type TextOp, textBox } from "./place-text";
import type { Proposal } from "./proposals";
import { ensureSounds, soundSeconds } from "./sounds";
import { momentOf, setStage } from "./stage";
import { CASES, type EffectCase } from "./test-cases";
import { contextWith, factsWith, HEAD, heads, SOURCE } from "./test-facts";
import { titlesPathFor } from "./titles";

const MOVIE = join(mkdtempSync(join(tmpdir(), "clips-every-")), "streamer-a.mp4");
const EDIT = wholeProject({ video: MOVIE, durationUs: 30_000_000, ...SOURCE });
const written = (text: string) => ({ text, lines: [1], fromSec: 0, toSec: 2, unheardNames: [] });
writeFileSync(
    titlesPathFor(MOVIE),
    SafeJSON.stringify({
        version: 1,
        movie: MOVIE,
        model: "none",
        provider: "none",
        effort: "none",
        askedAt: "2026-01-02T10:00:00.000Z",
        calls: 1,
        durationMs: 1,
        costUsd: null,
        hooks: [written("Tohle nikdo nečekal"), written("Konec streamu")],
        title: null,
        leftOut: [],
    })
);

process.env.GENESIS_TOOLS_HOME = dirname(MOVIE);
writeFileSync(join(dirname(MOVIE), "streamer-a.voice.m4a"), "voice");
writeFileSync(join(dirname(MOVIE), "song.wav"), "music");
const newFacts = () => ({ audioFacts: { movieTracks: 1, mixedFrom: [] } });
const withMusic = applyOp(EDIT, { op: "music", file: join(dirname(MOVIE), "song.wav") }, newFacts());

/** It places the texts of the others, and draws nothing that could be changed. */
const DRAWS_NOTHING: ReadonlySet<string> = new Set(["safe-zones"]);
const caseOf = (id: string): EffectCase => {
    const found = CASES[id];

    if (!found) {
        throw new Error(`${id} has no made-up clip in test-cases.ts`);
    }

    return found;
};
const shown = EFFECTS.filter((effect) => !DRAWS_NOTHING.has(effect.id));

function maker(id: string) {
    const { facts, context, look, atSec, effect: own } = caseOf(id);
    const effect = own ?? EFFECTS.find((item) => item.id === id);

    if (!effect) {
        throw new Error(`no effect ${id}`);
    }

    const input = {
        facts: { ...factsWith(facts), movie: MOVIE },
        context: contextWith(context),
        look: { ...OWNERS_LOOK, ...look },
        off: new Set<string>(),
    };
    const stage = setStage(input);
    const [first] = stage.found(effect);
    const at = atSec ?? (first ? momentOf(first) : undefined);

    if (at === undefined) {
        throw new Error(`${id} does not come in its own case: ${effect.consider(stage.scene(id)).why}`);
    }

    /** The proposal with these values of a person. */
    const made = (values: ParamValues) => {
        const entry = { effect: id, momentSec: at, values };
        return setStage({ ...input, tuned: [entry] }).one(effect, entry);
    };
    return { effect, first, made, momentSec: at };
}

/** The lowest, the highest and what else a person can set, for each kind of control. */
function valuesOf(param: EffectParam, options: readonly ParamOption[] | undefined): ParamValue[] {
    switch (param.kind) {
        case "number":
            return [param.min, param.max];
        case "choice":
            return (options ?? param.options).map((option) => option.id);
        case "switch":
            return [true, false];
        case "text":
            return ["Nahrát hru", "x".repeat(param.maxChars)];
        case "lines":
            return [[{ fromSec: 5, toSec: 6, text: "Úplně jiná slova" }]];
        case "color":
            return ["#00FF88", "#000000"];
        case "place":
            return [
                { x: 0, y: 0 },
                { x: 1, y: 1 },
                { x: 0.4, y: 0.6 },
            ];
        case "box":
            return [
                { x: 0, y: 0, width: 1, height: 1 },
                { x: 0.7, y: 0.6, width: 0.1, height: 0.1 },
                { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
                // Inside the webcam window of these clips.
                { x: 0.8, y: 0.05, width: 0.1, height: 0.1 },
            ];
        case "span":
            return [
                { fromSec: 3, toSec: 3 + param.minSec },
                { fromSec: 5, toSec: Math.min(30, 5 + param.maxSec) },
            ];
        case "look":
            return [textLookSchema.parse({ type: { font: "poppins", weight: 700 }, fill: { color: "#00FF88" } })];
    }
}

const editFor = (id: string) => (CASES[id]?.context?.music ? withMusic : EDIT);

function inEditor(ops: readonly EditOp[], before: EditProject): EditProject {
    ensureSounds(ops);

    // A sound that is made of the clip's own needs a real movie; the editor only asks whether the file is there.
    for (const op of ops) {
        if (op.op === "voiceover" && op.file && takeSeconds(op.file) !== null) {
            mkdirSync(dirname(op.file), { recursive: true });
            writeFileSync(op.file, "sound");
        }
    }

    return ops.reduce(
        (now, op) =>
            applyOp(now, op, {
                ...newFacts(),
                ...(op.op === "voiceover" ? { voiceoverDurationUs: Math.round(soundSeconds(op.file) * 1e6) } : {}),
            }),
        before
    );
}
const versions = (proposal: Proposal) => [{ ops: proposal.ops }, ...(proposal.variants ?? [])];
const drawn = (proposal: Proposal) => SafeJSON.stringify([proposal.reason, versions(proposal).map(({ ops }) => ops)]);

/** The texts that stand outside the picture, or under the bars at its top and its bottom. */
function outside(ops: Proposal["ops"]): TextOp[] {
    const looks = looksOf(ops);
    return ops.filter((op): op is TextOp => {
        if (op.op !== "text" || op.behind) {
            return false;
        }

        const box = textBox(op, { x: op.x ?? 0.5, y: op.y ?? 0.5 }, { width: 1080, height: 1920 }, looks);
        return box.x < -0.02 || box.x + box.width > 1.02 || box.y < 0 || box.y + box.height > 0.98;
    });
}

/** What a clip looks and sounds like, without the ids and without the shape of the picture, which every layout sets. */
const lookOf = ({ clips, texts, zooms, layers, shapes, redactions, audio, cards, progress, frame }: EditProject) =>
    SafeJSON.stringify({
        clips: clips.map(({ fromUs, toUs, speed }) => [fromUs, toUs, speed]),
        things: [texts, zooms, layers?.media, shapes, redactions, audio.voiceovers].map((list) => list?.length ?? 0),
        // The editor writes its usual lanes out as soon as one of them was touched.
        lanes: (audio.lanes ?? []).flatMap(({ file, volume, name, mutedRanges }) =>
            file || name || volume !== 1 || mutedRanges?.length ? [[file, volume, name, mutedRanges?.length ?? 0]] : []
        ),
        music: audio.music?.startMs ?? 0,
        card: cards?.intro !== undefined,
        progress: progress?.show ?? false,
        layout: [frame?.layout?.scale ?? 1, frame?.layout?.align ?? "center", frame?.layout?.focusTrack?.length ?? 0],
    });

/** What stays in the edit after the proposal was taken out of it again. */
function leftOf(proposal: Proposal, before: EditProject, edit: EditProject): string[] {
    const made = madeItems([proposal], before, edit).get(proposal.id);
    const steps = clockAfter({ steps: [], remove: [], add: [proposal], edit: before });
    const out = [...removeOps(proposal, made, edit), ...withoutClock([proposal], steps, edit)];
    const [was, is] = [lookOf(before), lookOf(inEditor(out, edit))];
    return is === was ? [] : [`taken out it leaves ${is} and not ${was}`];
}

/** What the editor refuses of a proposal, and which of its texts nobody could read. */
function wrongWith(proposal: Proposal, id: string): string[] {
    return versions(proposal).flatMap(({ ops }) => {
        const texts = outside(ops).map((op) => `"${op.text.slice(0, 20)}" stands outside the picture`);

        try {
            const edit = inEditor(ops, editFor(id));
            return [...texts, ...leftOf({ ...proposal, ops }, editFor(id), edit)];
        } catch (error) {
            return [...texts, `the editor says: ${error instanceof Error ? error.message : error}`];
        }
    });
}

/** Tries every control of an effect at its ends, and names each one that does nothing or makes something wrong. */
function problemsOf(id: string): string[] {
    const { effect, made } = maker(id);
    const usual = made({});

    if ("refused" in usual) {
        return [usual.refused];
    }

    const own = CASES[id]?.values;
    const valuesFor = (param: EffectParam) => [
        ...(own?.[param.id] ?? []),
        ...valuesOf(param, usual.options?.[param.id]),
    ];
    return [
        ...wrongWith(usual, id),
        ...effect.params.flatMap((param) => {
            // A control that waits for another one is tried with that one changed.
            const other = effect.params.find((item) => item.id === param.after);
            const changed = other && valuesFor(other).find((value) => value !== other.default);
            const base = other && changed !== undefined ? { [other.id]: changed } : {};
            const before = made(base);
            const tried = valuesFor(param).map((value) => ({ value, answer: made({ ...base, [param.id]: value }) }));
            const works = tried.some(
                ({ answer }) => !("refused" in answer || "refused" in before) && drawn(answer) !== drawn(before)
            );
            const wrong = tried.flatMap(({ value, answer }) =>
                "refused" in answer
                    ? []
                    : wrongWith(answer, id).map(
                          (why) => `${param.id} at ${SafeJSON.stringify(value).slice(0, 60)}: ${why}`
                      )
            );
            const refused = tried.flatMap(({ answer }) => ("refused" in answer ? [answer.refused] : []));
            const isElsewhere = CASES[id]?.elsewhere?.includes(param.id);
            return works || isElsewhere ? wrong : [...wrong, `${param.id} changes nothing. ${refused.join(" | ")}`];
        }),
    ];
}

describe("every effect", () => {
    test("has a control or says why not, and its names are its own", () => {
        for (const effect of EFFECTS) {
            const ids = [...effect.params, ...effect.numbers].map((param) => param.id);
            expect([effect.id, new Set(ids).size]).toEqual([effect.id, ids.length]);
            expect([effect.id, effect.params.length > 0 || Boolean(effect.nothingToChange)]).toEqual([effect.id, true]);
            expect([effect.id, effect.params.filter((param) => param.main).length <= 3]).toEqual([effect.id, true]);
        }

        expect(EFFECTS.filter((effect) => effect.nothingToChange).length).toBeLessThanOrEqual(1);
    });

    test("no field of an effect hides a getter of its class", () => {
        const getters = Object.entries(Object.getOwnPropertyDescriptors(ClipEffect.prototype))
            .filter(([, descriptor]) => descriptor.get)
            .map(([name]) => name);
        expect(getters).toEqual(["numbers"]);
        expect(EFFECTS.filter((effect) => getters.some((name) => Object.hasOwn(effect, name)))).toEqual([]);
    });

    test("a label is plain words", () => {
        const labels = EFFECTS.flatMap((effect) => [...effect.params, ...effect.numbers].map((param) => param.label));
        expect(
            labels.filter((label) => /[_{}]|\b(ms|px|ops?|JSON|canvas|threshold|z-score|overlay)\b/.test(label))
        ).toEqual([]);
        expect(labels.filter((label) => !/^[A-Z]/.test(label) || label.endsWith("."))).toEqual([]);
    });

    test.each(shown.map((effect) => effect.id))("%s: each control works at its ends, and the editor takes it", (id) => {
        expect(problemsOf(id)).toEqual([]);
    });

    // A scan finds no face for some seconds, or a sensor did not run. A clip must lose the effect then, and not its draft.
    test.each(shown.map((effect) => effect.id))("%s: a hole in what was measured breaks nothing", (id) => {
        const { facts, context, look, effect: own } = caseOf(id);
        const effect = own ?? EFFECTS.find((item) => item.id === id);
        const all = factsWith(facts).facts;
        const isFace = (fact: Fact) => fact.kind === "head";
        const { momentSec } = maker(id);
        const holes: Fact[][] = [
            [],
            ...[...new Set(all.map((fact) => fact.kind))].map((kind) => all.filter((fact) => fact.kind !== kind)),
            // One reading of the face alone, a third of a second beside the moment, and a face somewhere else.
            [...all.filter((fact) => !isFace(fact)), ...heads(momentSec + 0.3, momentSec + 0.5, () => HEAD)],
            [...all.filter((fact) => !isFace(fact)), ...heads(0, 30, () => ({ ...HEAD, x: 0.05, y: 0.8 }))],
        ];

        for (const left of holes) {
            const stage = setStage({
                facts: { ...factsWith(left), movie: MOVIE },
                context: contextWith(context),
                look: { ...OWNERS_LOOK, ...look },
                off: new Set<string>(),
            });
            expect(() => effect && stage.found(effect)).not.toThrow();
            expect(() => effect && stage.one(effect, { effect: id, momentSec, values: {} })).not.toThrow();
        }
    });

    test("comes by itself in its made-up clip", () => {
        // The archive of a streamer is a folder of files, which archive.test.ts makes. The sticker comes with a hidden word.
        const waiting = shown.filter((effect) => !maker(effect.id).first).map((effect) => effect.id);
        expect(waiting).toEqual(["said-before", "mouth-sticker"]);
    });
});
