import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { undoLastEdit } from "@app/recorder/lib/movie-client";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    applyOp,
    projectPathFor,
    readProject,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { warningsOf } from "./card-warnings";
import { fights } from "./claims";
import { saveClip } from "./clip";
import { acceptProposals, dropProposals, mayStand, proposeForMovie, viewersOf } from "./clip-proposals";
import { EFFECTS, habit, learn, propose, reopenUndone, withinBudget } from "./director";
import { effectsOff, switchEffect } from "./effect-settings";
import { withoutNames } from "./effects/chat-punchline";
import type { Box, Fact } from "./facts";
import { saveFacts } from "./facts";
import { type Proposal, proposalSchema, saveProposals } from "./proposals";
import { readStreamerMemory, streamerMemorySchema } from "./streamer-memory";
import { closeness, contextWith, factsWith, HEAD, heads, of, SOURCE, speech, WEBCAM } from "./test-facts";

/** A full camera until 14 s, then a game with the webcam in the corner; a fail at 20 s that the chat answers. */
const STREAM: Fact[] = [
    ...heads(0, 14, () => ({ x: 0.45, y: 0.25, width: 0.12, height: 0.22 }), null),
    { kind: "webcam-box", fromSec: 14, toSec: 30, box: WEBCAM, score: 0.9 },
    ...heads(14, 30, () => HEAD, null),
    ...speech(1, "Dámy a pánové, dneska to konečně dáme."),
    ...speech(21, "To není možné, já končím."),
    { kind: "loudness", atSec: 20, z: 4.4 },
    { kind: "sound", fromSec: 19.9, toSec: 20.7, label: "shout", score: 0.8 },
    {
        kind: "chat-spike",
        fromSec: 23,
        toSec: 27,
        people: 24,
        z: 6,
        sample: ["KEKW KEKW", "@alice to snad ne", "zase konečně končíš jo?", "bob_99 měl pravdu"],
    },
];

const made = (parts: Partial<Proposal>): Proposal => ({
    id: `${parts.effect ?? "x"}-${parts.atSec ?? 0}`,
    effect: "x",
    atSec: 0,
    toSec: 1,
    size: "small",
    reason: "",
    score: 0.5,
    ops: [],
    state: "proposed",
    ...parts,
});

/** Without the effects that need the same moment, the zoom is the one that stands on it. */
const NO_REPLAY = new Set([...effectsOff(EFFECTS), "instant-replay", "reaction-first", "three-hooks"]);

describe("propose", () => {
    test("a stream clip gets a layout for each part, loses its quiet end, gets captions, one chat line and one replay, and no zoom beside it", () => {
        const list = propose({ facts: factsWith(STREAM), context: contextWith() });
        expect(list.map((item) => item.effect)).toEqual([
            "head-center",
            "face-over-game",
            "good-part",
            "acting-captions",
            "instant-replay",
            "chat-punchline",
        ]);
        expect(list.every((item) => item.reason.endsWith("."))).toBe(true);
        expect(of(list, "face-over-game")[0]).toMatchObject({ atSec: 14, toSec: 30 });
    });

    test("every operation is taken by the editor, and all of them stand in one clip", () => {
        const list = propose({ facts: factsWith(STREAM), context: contextWith(), off: NO_REPLAY });
        const project = list
            .flatMap((item) => item.ops)
            .reduce(
                (edit, op) => applyOp(edit, op),
                wholeProject({ video: "/tmp/a.mp4", durationUs: 30_000_000, ...SOURCE })
            );
        expect(project.frame).toMatchObject({ aspect: "9:16", fit: "cover" });
        expect(project.frame?.layout?.focusTrack?.length).toBeGreaterThan(0);
        expect(project.layers?.media.map((layer) => layer.name)).toEqual(["Game", "Face", "Closer to the face"]);
        expect(closeness(project)).toHaveLength(1);
    });

    test("the zoom lands on the face where the layout puts it", () => {
        const [zoom] = of(propose({ facts: factsWith(STREAM), context: contextWith(), off: NO_REPLAY }), "punch-in")[0]
            .ops;
        // The webcam fills the top 38% of the picture, and the head stands a little left of its right third.
        const track = zoom.op === "layerAdd" ? (zoom.track ?? []) : [];
        const close = track.map((key) => key.crop ?? WEBCAM).sort((a, b) => a.width - b.width)[0];
        expect(close.x).toBeLessThan(HEAD.x);
        expect(close.x + close.width).toBeGreaterThan(HEAD.x + HEAD.width);
        // It starts and ends as the camera stands, and never leaves its part: the edge to the game stays where it is.
        expect(track.at(0)?.crop).toEqual(track.at(-1)?.crop);
        expect(new Set(track.map(({ x, y, width }) => `${x} ${y} ${width}`)).size).toBe(1);
    });

    test("nothing happens in a quiet clip, so nothing but captions is proposed", () => {
        const list = propose({
            facts: factsWith([...speech(2, "Jedna dvě tři čtyři pět šest sedm.")]),
            context: contextWith(),
        });
        expect(list.map((item) => item.effect)).toEqual(["acting-captions"]);
    });

    test("a calm story gets one slow zoom, in the silence after its last sentence", () => {
        const list = propose({
            facts: factsWith([
                ...heads(0, 30, () => ({ x: 0.45, y: 0.25, width: 0.12, height: 0.22 })),
                ...speech(5, "A on mi na to řekl že nic."),
            ]),
            context: contextWith(),
        });
        expect(of(list, "punch-in")).toEqual([]);
        const zooms = of(list, "slow-push");
        expect(zooms).toHaveLength(1);
        expect(zooms[0].atSec).toBeCloseTo(7.5, 1);
    });
    test("a replay never repeats a sentence", () => {
        const talk = [
            ...STREAM.filter((fact) => fact.kind !== "word"),
            ...speech(17, "tohle je dlouhá věta která pořád běží dál"),
        ];
        expect(of(propose({ facts: factsWith(talk), context: contextWith() }), "instant-replay")).toEqual([]);
    });
});

describe("a short window with weak edges", () => {
    test("a sub alert with a face lays out nothing, a short webcam with clear edges still does", () => {
        const alert = { x: 0.2, y: 0, width: 0.102, height: 0.33 };
        const facts = (score: number) =>
            factsWith([
                ...heads(0, 30, () => HEAD),
                { kind: "webcam-box", fromSec: 8, toSec: 10.4, box: alert, score },
            ]);
        expect(of(propose({ facts: facts(0.78), context: contextWith() }), "face-over-game")).toEqual([]);
        expect(of(propose({ facts: facts(1), context: contextWith() }), "face-over-game")).toHaveLength(1);
    });
});

describe("faces that are no person", () => {
    const photo = () => ({ x: 0.55, y: 0.62, width: 0.03, height: 0.05 });

    test("a face in a photo of an article lays out nothing, so the article is not cut in half", () => {
        const list = propose({ facts: factsWith(heads(0, 30, photo)), context: contextWith() });
        expect(of(list, "head-center")).toEqual([]);
        const [whole] = of(list, "whole-picture");
        expect(whole.ops).toMatchObject([{ op: "frame", aspect: "9:16", fit: "contain" }]);
        const movie = wholeProject({ video: "/tmp/a.mp4", durationUs: 30_000_000, ...SOURCE });
        const edit = whole.ops.reduce(
            (edit, op) => applyOp(edit, op, { audioFacts: { movieTracks: 1, mixedFrom: [] } }),
            movie
        );
        const accepted = { ...whole, state: "accepted" as const };
        expect(reopenUndone([accepted], edit)[0].state).toBe("accepted");
        expect(reopenUndone([accepted], movie)[0].state).toBe("proposed");
    });

    test("the camera does not leave the person for a face in a sub alert", () => {
        const person = () => ({ x: 0.42, y: 0.25, width: 0.18, height: 0.32 });
        const alert = () => ({ x: 0.23, y: 0.16, width: 0.03, height: 0.06 });
        const facts = factsWith([...heads(0, 8, person), ...heads(8, 11, alert), ...heads(11, 30, person)]);
        const [proposal] = of(propose({ facts, context: contextWith() }), "head-center");
        const [frame] = proposal.ops;
        const track = frame.op === "frame" ? (frame.layout?.focusTrack ?? []) : [];
        expect(track.every((key) => Math.abs(key.x - 0.51) < 0.02)).toBe(true);
    });
});

describe("a layout that was decided", () => {
    test("is not asked again when a later scan starts its first stretch elsewhere", () => {
        const person = () => ({ x: 0.42, y: 0.25, width: 0.18, height: 0.32 });
        const facts = factsWith([...heads(20, 30, person)]);
        const [first] = of(propose({ facts, context: contextWith() }), "head-center");
        const previous = [{ ...first, atSec: 5, state: "accepted" as const }];
        const list = propose({ facts, context: contextWith(), previous });
        expect(of(list, "head-center")).toHaveLength(1);
    });
});

describe("the camera", () => {
    test("stands still while the head stays near the middle, and moves once when it leaves", () => {
        const at = (x: number): Box => ({ x: x - 0.05, y: 0.2, width: 0.1, height: 0.2 });
        const trackOf = (box: (sec: number) => Box) => {
            const facts = factsWith(heads(0, 30, box));
            const chosen = (effect: string) => (effect === "head-center" ? [{ follow: "calm" }] : []);
            const [op] = of(propose({ facts, context: contextWith(), chosen }), "head-center")[0].ops;
            return op.op === "frame" ? (op.layout?.focusTrack ?? []) : [];
        };
        expect(trackOf((sec) => at(0.5 + Math.sin(sec) * 0.03))).toHaveLength(1);
        const moved = trackOf((sec) => at(sec < 10 ? 0.4 : sec > 11 ? 0.6 : 0.4 + (sec - 10) * 0.2));
        expect(moved).toHaveLength(3);
        expect(moved.at(-1)?.x).toBeCloseTo(0.6, 1);
    });
});

describe("captions that act", () => {
    const captionsOf = (facts: Fact[]) =>
        of(propose({ facts: factsWith(facts), context: contextWith() }), "acting-captions")[0].ops.flatMap((op) =>
            op.op === "text" ? [op] : []
        );

    test("two to four words at a time, without overlap", () => {
        const texts = captionsOf(speech(1, "já jsem si myslel že to dneska konečně celé vyhrajeme kluci moji"));
        const counts = texts.map((text) => text.text.split(" ").length);
        expect(Math.max(...counts)).toBeLessThanOrEqual(4);
        expect(Math.min(...counts)).toBeGreaterThanOrEqual(2);
        expect(texts.every((text, index) => index === 0 || Number(texts[index - 1].to) <= Number(text.from))).toBe(
            true
        );
    });

    test("a shout is larger than a whisper", () => {
        const texts = captionsOf([
            ...speech(1, "tohle říkám úplně potichu"),
            ...speech(5, "A TEĎ ŘVU"),
            { kind: "loudness", atSec: 1.5, z: -1.5 },
            { kind: "loudness", atSec: 5.2, z: 3 },
        ]);
        const quiet = texts.find((text) => text.text.startsWith("tohle"));
        const loud = texts.find((text) => text.text.startsWith("A TEĎ"));
        expect(loud?.size).toBeGreaterThan((quiet?.size ?? 1) * 1.5);
    });
});

describe("names of viewers", () => {
    const viewers = new Set(["alice", "karel"]);

    test("a name in front goes away, a name inside drops the message", () => {
        expect(withoutNames("@alice @bob: to snad ne", viewers)).toBe("to snad ne");
        expect(withoutNames("to říkal @alice včera", viewers)).toBeNull();
        expect(withoutNames("Karel měl zase pravdu", viewers)).toBeNull();
        expect(withoutNames("bob_99 měl pravdu", new Set())).toBeNull();
        expect(withoutNames("@alice", viewers)).toBeNull();
        expect(withoutNames("řekni to Alici prosím", viewers)).toBeNull();
        expect(withoutNames("karel měl pravdu", new Set(["karel_123"]))).toBeNull();
        expect(withoutNames("to snad ne, kluci", viewers)).toBe("to snad ne, kluci");
    });

    test("a name that is read aloud is hidden in the captions, and ordinary words stay", () => {
        const facts = factsWith(speech(1, "Zelený Medvěd napsal, že to bylo zelený jako tráva."));
        const list = propose({ facts, context: contextWith({ viewers: new Set(["zelenymedved", "trava", "alice"]) }) });
        const said = of(list, "acting-captions")[0]
            .ops.flatMap((op) => (op.op === "text" ? [op.text] : []))
            .join(" ");
        expect(said).toBe("••• ••• napsal že to bylo zelený jako tráva");
    });

    test("the message stands beside the face, also while a zoom is on", () => {
        const face = { x: 0.42, y: 0.27, width: 0.16, height: 0.38 };
        const spike: Fact = {
            kind: "chat-spike",
            fromSec: 5,
            toSec: 9,
            people: 30,
            z: 8,
            sample: ["to snad nemyslíš vážně?"],
        };
        const facts = factsWith([...heads(0, 30, () => face), spike]);
        const [op] = of(propose({ facts, context: contextWith() }), "chat-punchline")[0].ops;
        expect(op.op === "text" ? op.y : 0).toBeGreaterThan(face.y + face.height + 0.07);
    });
    test("no name reaches an operation or a reason", () => {
        const sample = [
            "@alice proč to pořád děláš?",
            "ptal se @carol na to včera?",
            "karel je dneska úplně nejlepší",
            "dneska to vyhraje Alice, ne?",
        ];
        const facts = factsWith([{ kind: "chat-spike", fromSec: 5, toSec: 9, people: 30, z: 8, sample }]);
        const list = propose({ facts, context: contextWith({ viewers }) });
        expect(of(list, "chat-punchline")).toHaveLength(1);
        expect(SafeJSON.stringify(list)).not.toMatch(/alice|carol|karel|@/i);
    });
});

describe("the budget", () => {
    test("strong effects stand apart, two in half a minute and one star, and the best score wins", () => {
        const kept = withinBudget([
            made({ effect: "a", atSec: 3, size: "large", score: 0.6 }),
            made({ effect: "b", atSec: 6, size: "large", score: 0.8 }),
            made({ effect: "c", atSec: 12, size: "large", score: 0.4 }),
            made({ effect: "d", atSec: 7, size: "star", score: 0.5 }),
            made({ effect: "e", atSec: 20, size: "star", score: 0.7 }),
        ]);
        // "c" stands far enough from both, but two strong effects in half a minute are what a calm clip carries.
        expect(kept.map((item) => item.effect)).toEqual(["b", "e"]);
    });

    test("an accepted proposal stays, whatever comes later", () => {
        const kept = withinBudget([
            made({ effect: "a", atSec: 3, size: "large", score: 0.3, state: "accepted" }),
            made({ effect: "b", atSec: 6, size: "large", score: 0.9 }),
        ]);
        expect(kept.map((item) => item.effect)).toEqual(["a"]);
    });

    test("proposals share a moment only when their operations do not fight", () => {
        const text = (y: number) => made({ ops: [{ op: "text", from: 1, to: 3, text: "x", y }] });
        const zoom = (from: number, target?: "canvas") =>
            made({ ops: [{ op: "zoom", from, to: from + 2, ...(target ? { target } : {}) }] });
        expect(fights(text(0.2), text(0.7))).toBe(false);
        expect(fights(text(0.7), text(0.72))).toBe(true);
        expect(fights(zoom(1), zoom(2))).toBe(true);
        expect(fights(zoom(1), zoom(3))).toBe(false);
        expect(fights(zoom(1), zoom(1, "canvas"))).toBe(false);
        expect(fights(zoom(1), text(0.5))).toBe(false);
        expect(
            fights(made({ ops: [{ op: "frame", aspect: "9:16" }] }), made({ ops: [{ op: "frame", aspect: "1:1" }] }))
        ).toBe(true);
    });
});

describe("warnings beside a finished clip", () => {
    test("a stretch whose start was cut away keeps its warning, at the first second that plays", () => {
        const folder = mkdtempSync(join(tmpdir(), "clips-warning-"));
        const movie = join(folder, "movie.mp4");
        const warning = { id: "w1", effect: "do-not-clip", atSec: 2, toSec: 9, size: "small", score: 1, ops: [] };
        const reason = "He asks for no clip at 2 to 9 s";
        saveProposals({
            version: 1,
            movie,
            proposals: [proposalSchema.parse({ ...warning, reason, state: "proposed" })],
        });
        const spans = [{ atSec: 0, fromSec: 5, toSec: 20, speed: 1 }];
        const [shown] = warningsOf(movie, { path: movie, isNow: true, spans }, null);
        expect(shown).toMatchObject({ atSec: 0, say: "He asks for no clip at 0:00" });
        rmSync(folder, { recursive: true, force: true });
    });
});

describe("warnings", () => {
    const warningsOf = (facts: Fact[], kept = [{ fromSec: 0, toSec: 30 }]) =>
        propose({ facts: factsWith(facts), context: contextWith({ kept }) }).filter((item) => item.ops.length === 0);

    test("a cut inside a laugh or a sentence is named, a finished one is not", () => {
        const laugh: Fact = { kind: "sound", fromSec: 28.5, toSec: 30, label: "laugh", score: 0.9 };
        expect(warningsOf([laugh]).map((item) => item.reason)).toEqual([
            "The cut at 0:30.0 ends inside a laugh. Let it finish.",
        ]);
        expect(warningsOf(speech(28.8, "Hotovo. A pak jsem"))[0].reason).toContain("middle of a sentence");
        expect(warningsOf(speech(28.8, "A pak jsem odešel."))).toEqual([]);
    });

    test("a cut that was made in the editor counts too", () => {
        const laugh: Fact = { kind: "sound", fromSec: 9, toSec: 12, label: "laugh", score: 0.9 };
        const kept = [
            { fromSec: 0, toSec: 10 },
            { fromSec: 20, toSec: 30 },
        ];
        expect(warningsOf([laugh])).toEqual([]);
        expect(warningsOf([laugh], kept)).toHaveLength(1);
    });

    test("the words neklipujte, neklipovat and neklipuj are marked, klipujte is not", () => {
        for (const word of ["Neklipujte", "neklipovat,", "neklipuj!"]) {
            expect(of(warningsOf(speech(5, `tohle mi ${word}`)), "do-not-clip")).toHaveLength(1);
        }

        expect(of(warningsOf(speech(5, "tohle mi klipujte")), "do-not-clip")).toEqual([]);
    });
});

describe("learning", () => {
    const effectOf = (id: string) => {
        const effect = EFFECTS.find((item) => item.id === id);

        if (!effect) {
            throw new Error(id);
        }

        return effect;
    };

    test("each drop costs score, five in a row silence the effect, one yes ends the row", () => {
        let memory = streamerMemorySchema.parse({ version: 1, slug: "streamer-a" });
        const zoom = effectOf("punch-in");
        memory = learn(memory, zoom.id, "dropped");
        expect(habit(zoom, memory)).toBeLessThan(1);

        for (let count = 0; count < 4; count += 1) {
            memory = learn(memory, zoom.id, "dropped");
        }

        expect(habit(zoom, memory)).toBe(0);
        const list = propose({ facts: factsWith(STREAM), context: contextWith({ streamer: memory }) });
        expect(of(list, "punch-in")).toEqual([]);
        expect(habit(zoom, learn(memory, zoom.id, "accepted"))).toBe(1);
        expect(habit(effectOf("do-not-clip"), learn(memory, "do-not-clip", "dropped"))).toBe(1);
    });
});

describe("accept and drop", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";
    let movie = "";

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "clips-director-"));
        process.env.GENESIS_TOOLS_HOME = join(folder, "home");
        mkdirSync(process.env.GENESIS_TOOLS_HOME);
        movie = join(folder, "streamer-a.mp4");
        writeFileSync(movie, "");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        saveFacts({ ...factsWith(STREAM), movie });
        saveClip({
            version: 1,
            id: "streamer-a-1",
            title: "test",
            streamer: "streamer-a",
            language: "cs",
            movie,
            durationSec: 30,
            source: { site: "file", url: null, fromSec: 0, toSec: 30, chat: null },
            candidateId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
    });

    afterEach(() => {
        if (home === undefined) {
            delete process.env.GENESIS_TOOLS_HOME;
        } else {
            process.env.GENESIS_TOOLS_HOME = home;
        }

        rmSync(folder, { recursive: true, force: true });
    });

    test("the viewers are read from a chat replay as the download saves it", () => {
        const chat = join(folder, "chat.jsonl");
        const rows = [{ user: { id: "1", name: "Alice_99" } }, { user: null }, { user: "karel" }];
        writeFileSync(chat, rows.map((row) => SafeJSON.stringify(row)).join("\n"));
        expect([...viewersOf(chat)]).toEqual(["alice_99", "karel"]);
    });

    test("an effect that can harm somebody is off until a person switches it on", () => {
        expect(effectsOff(EFFECTS).has("said-before")).toBe(true);
        expect(effectsOff(EFFECTS).has("punch-in")).toBe(false);
        switchEffect("said-before", true);
        switchEffect("punch-in", false);
        expect(effectsOff(EFFECTS).has("said-before")).toBe(false);
        expect(effectsOff(EFFECTS).has("punch-in")).toBe(true);
        switchEffect("said-before", false);
        expect(effectsOff(EFFECTS).has("said-before")).toBe(true);
    });

    const editNow = () => readProject(projectPathFor(movie));

    const onlyTheZoom = () => {
        for (const effect of ["instant-replay", "reaction-first", "three-hooks"]) {
            switchEffect(effect, false);
        }
    };

    test("accept writes once as one change, and the recorder's undo opens the proposals again", async () => {
        onlyTheZoom();
        const ids = (await proposeForMovie(movie)).proposals
            .filter((item) => item.effect === "punch-in" || item.effect === "face-over-game")
            .map((item) => item.id);
        expect(ids).toHaveLength(2);
        await acceptProposals(movie, ids);
        const again = await acceptProposals(movie, ids);
        expect(again.changed).toEqual([]);
        expect(closeness(editNow())).toHaveLength(1);
        expect(editNow().layers?.media).toHaveLength(3);
        await undoLastEdit(movie);
        expect(closeness(editNow())).toEqual([]);
        expect(editNow().layers).toBeUndefined();
        const open = (await proposeForMovie(movie)).proposals.filter((item) => ids.includes(item.id));
        expect(open.map((item) => item.state)).toEqual(["proposed", "proposed"]);
    });

    test("an idea that a person saw is his to take or to drop, also when the new list comes out without it", async () => {
        onlyTheZoom();
        const [zoom] = of((await proposeForMovie(movie)).proposals, "punch-in");
        switchEffect("punch-in", false);
        const { file } = await acceptProposals(movie, [zoom.id]);
        expect(of(file.proposals, "punch-in").map((item) => [item.id, item.state])).toEqual([[zoom.id, "accepted"]]);
        expect(closeness(editNow())).toHaveLength(1);
        await undoLastEdit(movie);
        switchEffect("punch-in", true);
        const [again] = of((await proposeForMovie(movie)).proposals, "punch-in");
        switchEffect("punch-in", false);
        expect((await dropProposals(movie, [again.id])).changed.map((item) => item.state)).toEqual(["dropped"]);
        await expect(acceptProposals(movie, ["punch-in-9999"])).rejects.toThrow("No proposal punch-in-9999");
    });

    test("two that fight are named by their titles and not by ids", async () => {
        onlyTheZoom();
        const [zoom] = of((await proposeForMovie(movie)).proposals, "punch-in");
        const other = { ...zoom, id: "punch-in-77", atSec: zoom.atSec + 0.1 };
        expect(() => mayStand(other, [zoom])).toThrow(
            /^"[A-Z][^"]+" at \d+:\d\d\.\d and "[A-Z][^"]+" at \d+:\d\d\.\d change/u
        );
    });

    test("drop leaves the edit alone, is remembered for the streamer and does not come back", async () => {
        onlyTheZoom();
        const before = editNow();
        const [zoom] = of((await proposeForMovie(movie)).proposals, "punch-in");
        await dropProposals(movie, [zoom.id]);
        expect(editNow()).toEqual(before);
        expect(readStreamerMemory("streamer-a").effects["punch-in"]).toEqual({
            accepted: 0,
            dropped: 1,
            droppedInARow: 1,
        });
        const after = of((await proposeForMovie(movie)).proposals, "punch-in");
        expect(after.map((item) => item.state)).toEqual(["dropped"]);
    });

    test("an arrow takes the place of the circle, also when both bring the same view", async () => {
        const keys = Array.from({ length: 20 }, (_, index) => ({
            atSec: 4 + index / 10,
            box: { x: 0.9, y: 0.5, width: 0.04, height: 0.1 },
        }));
        const thing: Fact = { kind: "tracked", fromSec: 4, toSec: 5.9, x: 0.92, y: 0.55, score: 0.9, keys };
        const other: Fact = {
            ...thing,
            fromSec: 4.5,
            x: 0.5,
            keys: keys.map((key) => ({ ...key, atSec: key.atSec + 0.5 })),
        };
        saveFacts({ ...factsWith([...STREAM, thing, other]), movie });
        const marks = of((await proposeForMovie(movie)).proposals, "tracked-mark");
        expect(marks[0].ops.map((op) => op.op)).toEqual(["layerAdd", "shape"]);
        await acceptProposals(movie, [marks[0].id]);
        await acceptProposals(movie, [`${marks[0].id}:arrow`]);
        const edit = editNow();
        expect(edit.shapes?.map((shape) => shape.kind)).toEqual(["arrow"]);
        expect(edit.layers?.media.filter((layer) => layer.name === "Follow the thing")).toHaveLength(1);
    });

    test("another version of a hook takes the place of the accepted one, and the clip stays whole", async () => {
        const loud = { ...factsWith(STREAM), movie };
        saveFacts({ ...loud, facts: [...loud.facts, ...speech(9, "Tohle nejde. Vůbec to nejde.", 0.4)] });
        const [replay] = of((await proposeForMovie(movie)).proposals, "instant-replay");
        const [face] = of((await dropProposals(movie, [replay.id])).file.proposals, "reaction-first");
        const [hooks] = of((await dropProposals(movie, [face.id])).file.proposals, "three-hooks");
        const played = () => editNow().clips.map((clip) => [clip.fromUs / 1e6, clip.toUs / 1e6]);
        const [first, second] = hooks.variants ?? [];
        await acceptProposals(movie, [`${hooks.id}:${first.id}`]);
        const start = played()[0];
        expect(start[0]).toBeGreaterThan(3);
        await expect(acceptProposals(movie, [`${hooks.id}:${first.id}`, `${hooks.id}:${second.id}`])).rejects.toThrow(
            "one version"
        );
        const { file } = await acceptProposals(movie, [`${hooks.id}:${second.id}`]);
        expect(of(file.proposals, "three-hooks")[0]).toMatchObject({ state: "accepted", variant: second.id });
        expect(played()[0]).not.toEqual(start);
        const all = played().reduce((sum, [from, to]) => sum + to - from, 0);
        expect(all).toBeCloseTo(30 + played()[0][1] - played()[0][0], 2);
        expect(readStreamerMemory("streamer-a").effects["three-hooks"].accepted).toBe(1);
    });

    test("without the stacked layout the zoom goes where the head camera shows the face", async () => {
        onlyTheZoom();

        const list = (await proposeForMovie(movie)).proposals;
        const { file } = await dropProposals(movie, [of(list, "face-over-game")[0].id]);
        const [zoom] = of(file.proposals, "punch-in")[0].ops;
        expect(zoom.op === "zoom" && zoom.focus?.y).toBeCloseTo(0.165, 2);
    });
});
