import { describe, expect, test } from "bun:test";
import type { MethodDescriptor } from "@genesiscz/utils/api-descriptor";
import { companionChanges } from "../commands/compilation";
import { settingsFor } from "../commands/post";
import { changesOf } from "../commands/typed-values";
import { withOptions } from "../mcp/genesis-tools";
import { fights } from "./claims";
import { propose } from "./director";
import { bandsOps, coveredBy, ownFace, theirFace } from "./effects/call-faces";
import { callSplit } from "./effects/call-split";
import { casinoWarning } from "./effects/casino-warning";
import { everyoneReacts } from "./effects/everyone-reacts";
import { mailWarning } from "./effects/mail-warning";
import { musicWarning } from "./effects/music-warning";
import { otherFaces } from "./effects/other-faces";
import { clipPrivateMatcher, privateBlur } from "./effects/private-blur";
import { sponsorWarning } from "./effects/sponsor-warning";
import type { Box, Fact } from "./facts";
import { gameEnds } from "./games/said";
import type { Paired } from "./pair";
import { type EffectParam, valueReader } from "./params";
import { textBox } from "./place-text";
import { SAFE_ZONE } from "./safe-zone";
import { contextWith, factsWith, HEAD, heads, speech } from "./test-facts";

const at = (atSec: number, text: string, box: Box = { x: 0.1, y: 0.3, width: 0.3, height: 0.03 }): Fact => ({
    kind: "screen-text",
    atSec,
    text,
    box,
});
const music = (fromSec: number, toSec: number): Fact => ({
    kind: "sound",
    fromSec,
    toSec,
    label: "music",
    score: 0.6,
});

describe("safe zones", () => {
    test("no text stands under the buttons, and with room every text stays clear of the captions of the apps", () => {
        const facts = factsWith([
            ...heads(0, 30, () => HEAD),
            ...speech(2, "tak tohle je fakt neuvěřitelně dlouhá věta o tom co se stalo dneska ráno", 0.4),
            { kind: "chat-spike", fromSec: 9, toSec: 13, people: 30, z: 8, sample: ["to snad nemyslíš vážně kámo?"] },
        ]);
        const texts = propose({ facts, context: contextWith() }).flatMap((proposal) =>
            proposal.ops.flatMap((op) => (op.op === "text" && !op.behind ? [op] : []))
        );

        expect(texts.length).toBeGreaterThan(3);

        for (const op of texts) {
            const box = textBox(op, { x: op.x ?? 0.5, y: op.y ?? 0.12 });
            expect(box.x).toBeGreaterThanOrEqual(SAFE_ZONE.x);
            expect(box.x + box.width).toBeLessThanOrEqual(SAFE_ZONE.x + SAFE_ZONE.width + 0.001);
            expect(box.y).toBeGreaterThanOrEqual(SAFE_ZONE.y);
            expect(box.y + box.height).toBeLessThanOrEqual(SAFE_ZONE.y + SAFE_ZONE.height + 0.001);
        }
    });
});

describe("what is typed", () => {
    test("a setting of a card or of the music without its card or file is refused, not dropped", () => {
        for (const [flags, missing] of [
            [{ introLine: "two" }, "--intro"],
            [{ endLink: "https://example.com", end: "none" }, "--end"],
            [{ musicVolume: "0.5" }, "--music"],
        ] as const) {
            expect(() => companionChanges(flags)).toThrow(`needs ${missing} `);
        }

        expect(companionChanges({ intro: "Hello" })).toEqual([{ op: "intro", intro: { title: "Hello", seconds: 3 } }]);
    });

    test("a publisher setting with a misspelled platform is refused", () => {
        expect(settingsFor("tiktok", ["way=direct", "youtube.way=manual"])).toEqual({ way: "direct" });
        expect(() => settingsFor("tiktok", ["tikok.way=direct"])).toThrow("platform");
        expect(() => settingsFor("tiktok", ["a.tiktok.way=direct"])).toThrow("platform");
    });

    test("options of the wrong kind reach the schema as they are", () => {
        const method = { positional: ["from", "options"] } as unknown as MethodDescriptor;
        expect(withOptions(method, { from: 1, dry: true, options: "yes" }).options).toBe("yes");
        expect(withOptions(method, { from: 1, dry: true }).options).toEqual({ dry: true });
    });

    test("a number without its digits is refused, never read as zero", () => {
        const params = [
            { id: "turn", label: "Turn", kind: "number", min: -5, max: 5, step: 1, default: 1 },
        ] as unknown as EffectParam[];
        expect(changesOf(["turn=0"], params)).toEqual({ turn: 0 });

        for (const typed of ["turn", "turn=", "turn= "]) {
            expect(() => changesOf([typed], params)).toThrow("cannot take");
        }
    });
});

describe("private data", () => {
    test("finds keys, plates and addresses, and leaves scores and versions alone", () => {
        const labels = (text: string) => clipPrivateMatcher(text).map((match) => match.label);

        expect(labels("napiš na alice@example.com")).toEqual(["Email"]);
        expect(labels("SPZ 1AB 2345")).toEqual(["Licence plate"]);
        expect(labels("BA 123 CD")).toEqual(["Licence plate"]);
        expect(labels("bydlím na Dlouhá 12/3")).toEqual(["Address"]);
        // A JavaScript word boundary knows no accented first letter.
        expect(labels("bydlím na Šafaříkova 123/4")).toEqual(["Address"]);
        expect(labels("Čechova 12/3")).toEqual(["Address"]);
        expect(labels("110 00 Praha")).toEqual(["Address"]);
        expect(labels("120 kills 12/4/6 v1.2.3 · 14 500 Kč")).toEqual([]);
    });

    test("one blur for each value, held until other text takes its place, and two blurs never fight", () => {
        const facts = factsWith([
            at(1, "alice@example.com"),
            at(5, "Nastavení hry a ovládání"),
            at(8, "SPZ 1AB 2345", { x: 0.6, y: 0.6, width: 0.2, height: 0.04 }),
        ]);
        const [proposal] = privateBlur.propose(facts, contextWith());

        expect(proposal.ops.map((op) => op.op)).toEqual(["redact", "redact"]);
        expect(proposal.ops[0]).toMatchObject({ from: 1, to: 5, style: "blur", label: "Email" });
        expect(proposal.ops[1]).toMatchObject({ from: 8, to: 30, label: "Licence plate" });
        expect(proposal.reason).not.toContain("alice@example.com");
        expect(fights(proposal, proposal)).toBe(false);
    });

    test("a clip with nothing private on screen gets no proposal", () => {
        expect(privateBlur.propose(factsWith([at(1, "Nahrát hru")]), contextWith())).toEqual([]);
    });
});

describe("warnings", () => {
    test("music is named with its length, and a short jingle says nothing", () => {
        const [warning] = musicWarning.propose(factsWith([music(0, 3), music(4, 8), music(20, 22)]), contextWith());

        expect(warning.reason).toContain("Music plays for 10 of 30 s (0 to 8 s, 20 to 22 s)");
        expect(musicWarning.propose(factsWith([music(0, 3)]), contextWith())).toEqual([]);
    });

    test("sponsor and casino words, said or on screen, with the note of the profile", () => {
        const facts = factsWith([...speech(4, "mám pro vás slevový kód"), at(12, "Tipsport bonus")]);
        const [sponsor] = sponsorWarning.propose(
            facts,
            contextWith({ risks: ["Sponsor segments with discount codes."] })
        );
        const [casino] = casinoWarning.propose(facts, contextWith());

        expect(sponsor.reason).toContain("The profile notes: Sponsor segments");
        expect(casino.reason).toContain("Tipsport");
        expect(casino.atSec).toBe(12);
        expect(sponsorWarning.propose(factsWith(speech(1, "dneska hrajeme")), contextWith())).toEqual([]);
    });

    test("a large picture over the game that nobody names, with what it reads, and cut out whole", () => {
        const box = { x: 0.3, y: 0.3, width: 0.25, height: 0.3 };
        const facts = factsWith([
            { kind: "banner", fromSec: 12, toSec: 20, box },
            at(13, "NEW TV 65", { x: 0.35, y: 0.4, width: 0.1, height: 0.03 }),
            at(13, "Mise", { x: 0.05, y: 0.4, width: 0.1, height: 0.03 }),
        ]);
        const [warning] = sponsorWarning.propose(facts, contextWith());
        expect(warning.reason).toContain('0:12.0 to 0:20.0 ("NEW TV 65")');
        expect(warning.reason).not.toContain("Sponsor words");
        const cutting = contextWith({
            values: valueReader((id) => (id === "sponsor-warning" ? [{ action: "cut" }] : [])),
        });
        expect(sponsorWarning.propose(facts, cutting)[0].ops).toEqual([{ op: "cut", from: 10.5, to: 21.5 }]);
    });

    test("the game that writes how it ended is no advertisement", () => {
        const box = { x: 0.3, y: 0.3, width: 0.25, height: 0.3 };
        const banner = (text: string) =>
            factsWith([
                { kind: "banner", fromSec: 12, toSec: 20, box },
                at(13, text, { x: 0.35, y: 0.4, width: 0.1, height: 0.03 }),
            ]);
        const warns = (text: string) => sponsorWarning.propose(banner(text), contextWith()).length;
        const signal: Fact = {
            kind: "signal",
            id: "gta6-failed",
            fromSec: 13,
            toSec: 18,
            peakSec: 13,
            score: 0.7,
            sure: 0.8,
            say: "the game writes FAILED: he died",
        };
        const drawn = factsWith([{ kind: "banner", fromSec: 12, toSec: 20, box }, signal]);
        expect(sponsorWarning.propose(drawn, contextWith())).toEqual([]);
        expect(["DRE'QUAN DIED.", "WASTED", "MISSION FAILED", "NEW TV 65", "Everybody died of it"].map(warns)).toEqual([
            0, 0, 0, 1, 1,
        ]);
    });

    test("a player who stands still for a moment under an advertisement does not make it a part of the game", () => {
        const box = { x: 0.3, y: 0.3, width: 0.25, height: 0.3 };
        const game = (moves: (sec: number) => boolean) =>
            Array.from(
                { length: 60 },
                (_, index): Fact => ({
                    kind: "motion",
                    atSec: index / 2,
                    columns: 16,
                    cells: (moves(index / 2) ? "20" : "00").repeat(144),
                })
            );
        const banner: Fact = { kind: "banner", fromSec: 12, toSec: 24, box };
        const warns = (moves: (sec: number) => boolean) =>
            sponsorWarning.propose(factsWith([banner, ...game(moves)]), contextWith()).length;
        expect(warns((sec) => sec < 15 || sec > 17.5)).toBe(1);
        expect(warns((sec) => sec < 15)).toBe(0);
    });

    test("the buttons of an end screen are no advertisement when the title above them says it, also misread", () => {
        const box = { x: 0.26, y: 0.54, width: 0.48, height: 0.2 };
        const screen = (title: string) =>
            factsWith([
                { kind: "banner", fromSec: 12, toSec: 16, box },
                at(11, title, { x: 0.37, y: 0.25, width: 0.26, height: 0.08 }),
                at(11, "Title Soreen", { x: 0.43, y: 0.67, width: 0.14, height: 0.03 }),
            ]);
        const warns = (title: string) => sponsorWarning.propose(screen(title), contextWith()).length;
        expect(["Gane Over!", "Game Over!", "YOU DIED", "New phones"].map(warns)).toEqual([0, 0, 0, 1]);
    });

    test("a viewer who gave money is no sponsor", () => {
        const thanks = factsWith([at(0, "SPONZOR DÁRKU: alice - 1266 Kč")]);
        expect(sponsorWarning.propose(thanks, contextWith())).toEqual([]);
        expect(sponsorWarning.propose(factsWith([at(0, "SPONZOR STREAMU: Acme")]), contextWith())).toHaveLength(1);
    });

    test("an open mail box on screen", () => {
        expect(mailWarning.propose(factsWith([at(3, "Doručená pošta")]), contextWith())).toHaveLength(1);
    });

    test("other faces only without a webcam window, with two others for a second", () => {
        const crowd = [0, 0.2, 0.4].flatMap((offset) => heads(5, 6.4, () => ({ ...HEAD, x: offset })));

        expect(otherFaces.propose(factsWith(crowd), contextWith())).toHaveLength(1);
        expect(otherFaces.propose(factsWith(heads(5, 8, () => HEAD)), contextWith())).toEqual([]);
        const webcam: Fact = { kind: "webcam-box", fromSec: 0, toSec: 30, box: HEAD, score: 1 };
        expect(otherFaces.propose(factsWith([...crowd, webcam]), contextWith())).toEqual([]);
    });
});

const other = (name: string, offsetSec = 0): Paired => ({
    other: { movie: `/movies/${name}.mp4`, streamer: name, durationSec: 60, width: 1920, height: 1080 },
    offsetSec,
    by: "sound",
    score: 0.6,
    turns: [{ fromSec: 10, toSec: 16, face: HEAD }],
});
const pairOf = (more: Paired[] = []) => ({
    version: 1 as const,
    movie: "/movies/streamer-a.mp4",
    ...other("bob"),
    more,
});

describe("two or more streams", () => {
    const facts = factsWith([...heads(0, 30, () => HEAD), { kind: "loudness", atSec: 12, z: 3 }]);

    test("call split gives the speaker the larger part", () => {
        const [proposal] = callSplit.propose(facts, contextWith({ pair: pairOf() }));
        const at12 = proposal.ops.flatMap((op) =>
            op.op === "layerAdd" && (op.startUs ?? 0) <= 12e6 && (op.endUs ?? 0) > 12e6 ? [op] : []
        );

        expect(at12.map((op) => op.source ?? "file")).toEqual(["movie", "file"]);
        expect(at12[1].y).toBe(0.7);
        expect(callSplit.propose(facts, contextWith())).toEqual([]);
    });

    test("everyone reacts needs two others at the loudest second", () => {
        expect(everyoneReacts.propose(facts, contextWith({ pair: pairOf() }))).toEqual([]);
        const [proposal] = everyoneReacts.propose(facts, contextWith({ pair: pairOf([other("carol", 1)]) }));

        expect(proposal.atSec).toBe(11);
        expect(proposal.ops.map((op) => op.op)).toEqual(["frame", "layerAdd", "layerAdd", "layerAdd"]);
        expect(proposal.reason).toContain("bob, carol");
    });

    test("one band for each face, one above the other", () => {
        const ops = bandsOps({
            context: contextWith(),
            fromSec: 1,
            toSec: 4,
            bands: [
                { name: "me", share: 0.5, face: HEAD, window: false },
                { name: "other", share: 0.5, face: null, window: false, other: { pair: other("bob"), fromSec: 1 } },
            ],
        });

        expect(ops.map((op) => (op.op === "layerAdd" ? op.y : null))).toEqual([0.25, 0.75]);
    });
});

describe("private data that stands on a line more than once", () => {
    test("every place of a typed word gets its own blur", () => {
        const line = at(1, "redwood / redwood", { x: 0.1, y: 0.3, width: 0.6, height: 0.04 });
        const words = valueReader(() => [{ words: "redwood" }]);
        const facts = factsWith([line, at(1, "alice@example.com", { x: 0.1, y: 0.7, width: 0.3, height: 0.04 })]);
        const [built] = privateBlur.propose(facts, contextWith({ values: words }));

        expect(built.ops).toHaveLength(3);
        const onTheLine = built.ops.flatMap((op) =>
            op.op === "redact" && op.rect.y < 0.5 ? [[op.rect.x, op.rect.x + op.rect.width]] : []
        );
        // One stands at the start of the line and one at its end: two on the same word would be two as well.
        expect(onTheLine).toHaveLength(2);
        expect(Math.min(...onTheLine.map(([from]) => from))).toBeLessThanOrEqual(0.1);
        expect(Math.max(...onTheLine.map(([, to]) => to))).toBeGreaterThanOrEqual(0.7);
    });

    test("a value that was read a little beside its place stays covered at both", () => {
        const facts = factsWith([
            at(1, "alice@example.com", { x: 0.1, y: 0.3, width: 0.3, height: 0.04 }),
            at(2, "alice@example.com", { x: 0.18, y: 0.3, width: 0.3, height: 0.04 }),
        ]);
        const [proposal] = privateBlur.propose(facts, contextWith());
        const [op] = proposal.ops;

        expect(proposal.ops).toHaveLength(1);
        expect(op.op === "redact" ? op.rect.x : 1).toBeLessThanOrEqual(0.11);
        expect(op.op === "redact" ? op.rect.x + op.rect.width : 0).toBeGreaterThanOrEqual(0.47);
    });
});

describe("a hit that a warning refuses", () => {
    test("hides no hit beside it", () => {
        const facts = factsWith([...speech(0, "compose"), at(2, "Inbox")]);

        expect(mailWarning.propose(facts, contextWith())[0]?.atSec).toBe(2);
    });
});

describe("a picture of the game", () => {
    test("is no advertisement, whatever the game announces with it", () => {
        const facts = factsWith([
            { kind: "banner", fromSec: 12, toSec: 20, box: { x: 0.3, y: 0.3, width: 0.25, height: 0.3 } },
            {
                kind: "signal",
                id: "league-of-legends-spree",
                fromSec: 13,
                toSec: 14,
                peakSec: 13,
                score: 0.6,
                sure: 1,
                say: "a killing spree",
            },
        ]);

        expect(sponsorWarning.propose(facts, contextWith())).toEqual([]);
        expect(gameEnds(facts)).toEqual([]);
    });
});

describe("warnings that say and cut what is there", () => {
    test("a cut takes every mention of a row, not only the first", () => {
        const facts = factsWith([...speech(10, "kasino"), ...speech(13, "kasino"), ...speech(16, "kasino")]);
        const values = valueReader((id) => (id === "casino-warning" ? [{ action: "cut", room: 0 }] : []));
        const [proposal] = casinoWarning.propose(facts, contextWith({ values }));
        const cuts = proposal.ops.flatMap((op) => (op.op === "cut" ? [op.from] : []));

        expect(cuts).toEqual([10, 13, 16]);
        expect(proposal.reason).toContain("1 mention,");
    });

    test("the mail warning does not say that anything is blurred", () => {
        const [proposal] = mailWarning.propose(factsWith([at(3, "Doručená pošta")]), contextWith());

        expect(proposal.reason).not.toContain("Addresses are blurred");
    });
});

describe("faces from a second recording", () => {
    const left: Box = { x: 0.05, y: 0.1, width: 0.07, height: 0.13 };

    test("the lips shift is part of what the other recording covers", () => {
        expect(coveredBy(other("bob"), 60, 1)).toEqual({ fromSec: 0, toSec: 59 });
        expect(coveredBy(other("bob"), 60, -1)).toEqual({ fromSec: 1, toSec: 60 });
    });

    test("a head in a part without the webcam window is no window", () => {
        const layout = [{ kind: "stack" as const, fromSec: 20, toSec: 30, seam: 0.4, webcam: HEAD, game: HEAD }];
        const facts = factsWith(heads(0, 10, () => left));

        expect(ownFace(facts, contextWith({ layout }), 0, 10)).toEqual({ box: left, isWindow: false });
    });

    test("the face of the other one is the one of the turn that is shown", () => {
        const turns = [
            { fromSec: 1, toSec: 2, face: left },
            { fromSec: 8, toSec: 9, face: HEAD },
        ];

        expect(theirFace(turns, 7, 11)).toBe(HEAD);
        expect(theirFace(turns, 0, 3)).toBe(left);
    });
});
