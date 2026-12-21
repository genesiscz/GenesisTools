import { bassBus, breakbeat, drumBus, echo, musicBus, PALETTE, robotChain, singer, synth } from "../../palette";
import { chord, drums, GHOSTS, type Lyric, land, lift, subNote } from "../parts";
import { BOUNCING, type Riff, type RiffPlan, riff, vary } from "../riff";
import type { Style } from "../style";

const SHOUTS: Lyric[] = [
    {
        text: "Rewind",
        line: [
            ["R IY", 4, 3, 0],
            ["W AY N D", 8, 7, 0],
        ],
    },
    {
        text: "Selecta",
        line: [
            ["S EH", 2, 2, 0],
            ["L EH K", 4, 3, 2],
            ["T AH", 8, 6, 0],
        ],
    },
    {
        text: "Bring it back now",
        line: [
            ["B R IH NG", 0, 3, 0],
            ["IH T", 3, 2, 0],
            ["B AE K", 6, 4, 2],
            ["N AW", 11, 5, 0],
        ],
    },
];

/** Notes of a wobble for each beat. Straight and in threes, which is where the bounce comes from. */
const WOBBLES = [1, 1.5, 2, 3, 4, 6];

export const jumpUp: Style = {
    about: "a bouncing riff that answers itself, wobbles and shouts",
    bpm: 175,
    scale: "minor",
    keys: ["F", "F#", "G", "E"],
    titles: ["Rubber Room", "Wonky Donkey", "Bunker Bounce", "Cartoon Violence", "Trampoline", "Loose Screws"],
    compose(song, plan) {
        const { key, bpm } = song;
        const shape: RiffPlan = { cells: BOUNCING, away: [7, 7, 6, 2, 3, 4], voices: 3, restless: 0.45 };
        const riffs = [riff(song, shape), riff(song, shape)];
        const lines = riffs.map((first) => [first, vary(song, first, shape), first, vary(song, first, shape)]);
        const shout = song.pick(SHOUTS);
        const ghosts = [song.pick(GHOSTS), song.pick(GHOSTS)];
        const stabs = song
            .pick([
                [
                    [0, 3],
                    [6, 3],
                    [16, 3],
                    [22, 2],
                    [26, 4],
                ],
                [
                    [0, 2],
                    [3, 2],
                    [6, 6],
                    [19, 2],
                    [22, 7],
                ],
            ])
            .map(([step, steps]): [number, number] => [step, steps]);
        const changes = song.pick([
            [0, 0, 5, 6],
            [0, 3, 0, 6],
            [0, 5, 3, 4],
        ]);

        song.use("ghost", "hat", "openHat", "ride", "zap");
        song.voice("sub", { ...PALETTE.sub, trim: { peak: -13 } });
        song.voice("kick", PALETTE.kickHard);
        song.voice("snare", PALETTE.snare);
        song.voice("break", {
            source: breakbeat("rush", { kit: "bright", grit: 0.25 }),
            chain: [{ kind: "transient", attack: 3, sustain: -6 }],
            trim: { lufs: -20 },
            bus: "drums",
            effects: { highpass: 300 },
        });
        song.voice("bounce", {
            source: synth("bounce"),
            chain: [{ kind: "drive", amount: 8, shape: "tube", mix: 0.6 }],
            trim: { lufs: -15 },
            bus: "bass",
        });
        song.voice("wobble", {
            source: synth("wobble"),
            chain: [{ kind: "phaser", rate: 0.4, depth: 1, centre: 900, feedback: 0.4, mix: 0.3 }],
            trim: { lufs: -15 },
            bus: "bass",
        });
        song.voice("yoi", { source: synth("talker"), trim: { lufs: -15.5 }, bus: "bass" });
        // The rubber duck: the same riff two octaves up, for one bar in eight.
        song.voice("squeak", {
            source: synth("bounce"),
            chain: [{ kind: "comb", frequency: 640, feedback: 0.55, damp: 0.2, mix: 0.3 }, echo(song.step, 0.2, 0.3)],
            trim: { lufs: -19 },
            bus: "bass",
            effects: { highpass: 350, reverb: 0.12 },
        });
        song.voice("rave", {
            source: synth("hoover"),
            chain: [echo(song.step, 0.25, 0.4)],
            trim: { lufs: -20 },
            bus: "music",
            effects: { reverb: 0.3, width: 1.2 },
        });
        song.voice("mc", {
            source: singer(["AA"], { size: 0.98, vibrato: 0, glide: 0.02, layers: 2, breath: 0.15, spread: 0.4 }),
            chain: robotChain(song.step, 440 * 2 ** ((key.root + 24 - 69) / 12)),
            trim: { lufs: -16.5 },
            bus: "music",
            effects: { reverb: 0.25 },
        });

        const names = ["bounce", "wobble", "yoi"] as const;
        const say = (bar: number) => {
            for (const [word, step, steps, degree] of shout.line) {
                song.sing("mc", bar, step, steps, key.near(56, degree), word, 114);
            }
        };
        const bass = (from: number, bars: number, line: Riff[], voices: readonly string[] = names) => {
            for (let i = 0; i < bars; i += 2) {
                const bar = from + i;
                const answer = i % 8 === 6;

                for (const note of line[(i / 2) % line.length]) {
                    if (i % 16 === 14 && note.step >= 24) {
                        continue;
                    }

                    const at = bar + note.step / 16;
                    const midi = subNote(key.note(note.degree));
                    const jump = note.degree === 7 ? 12 : 0;
                    song.put("sub", bar, note.step, note.steps, midi, 112);

                    if (answer && note.step >= 16) {
                        song.put("squeak", bar, note.step, note.steps * 0.8, midi + 36 + jump, note.velocity);
                        song.lane("squeak", "table", [[at, 0.2 + note.shape * 0.6]], true);
                        continue;
                    }

                    const name = voices[note.voice % voices.length];
                    song.put(name, bar, note.step, note.steps, midi + 12 + jump, note.velocity);

                    if (name === "wobble") {
                        const speed = note.steps < 2 ? 4 : WOBBLES[Math.floor(note.shape * WOBBLES.length)];
                        song.lane(name, "lfoRate", [[at, (bpm / 60) * speed]], true);
                    } else {
                        song.lane(name, "table", [[at, note.shape * 0.6 - 0.1]], true);
                    }
                }
            }
        };
        const rave = (from: number, bars: number, velocity = 104) => {
            for (let i = 0; i < bars; i += 2) {
                const degree = changes[(i / 2) % 4];
                // A fifth and a minor third in one hand, moved around as a block: the sampler trick of 1992.
                const root = key.near(53, degree);
                chord(song, "rave", from + i, [root, root + 7, root + 15], { rhythm: stabs, velocity });
            }
        };
        const beat = {
            kick: "X.........x.....",
            turn: "X.....x...x.....",
            ghosts,
            hats: ["x.X.x.X.x.X.x.X."],
            openHat: "..x...x...x...x.",
        };
        const full = { ...beat, ride: "x...x...x...x..." };

        const { intro, build, drop, bridge, build2, drop2, outro } = plan;
        const half = intro.bars / 2;
        drums(song, intro, { beats: [{ kick: beat.kick, hats: beat.hats }], layer: { name: "break", wild: 0 } });
        rave(intro.from + half, half, 92);
        song.put("zap", intro.from, 0, 4, 48, 110);
        rave(build.from, build.bars - 1);
        lift(song, build);
        say(build.from + build.bars - 1);

        const quarter = drop.bars / 4;
        drums(song, drop, { land: true, beats: [beat, full], layer: { name: "break", wild: 0.05 } });
        bass(drop.from, quarter, lines[0], ["bounce", "yoi"]);
        bass(drop.from + quarter, quarter, lines[0]);
        bass(drop.from + quarter * 2, quarter, lines[1], ["wobble", "bounce"]);
        bass(drop.from + quarter * 3, quarter, lines[0]);

        land(song, bridge.from, 0.7);
        rave(bridge.from, bridge.bars);
        drums(
            song,
            { from: bridge.from + bridge.bars / 2, bars: bridge.bars / 2 },
            { beats: [{ kick: "X...............", snare: "............x...", hats: beat.hats }] }
        );
        say(bridge.from + 7);
        rave(build2.from, build2.bars - 1, 112);
        lift(song, build2);
        say(build2.from + build2.bars - 1);

        drums(song, drop2, { land: true, beats: [full, full, beat, full], layer: { name: "break", wild: 0.2 } });
        bass(drop2.from, quarter, lines[1], ["wobble", "yoi"]);
        bass(drop2.from + quarter, quarter, lines[1]);
        bass(drop2.from + quarter * 2, quarter, lines[0], ["yoi", "wobble"]);
        bass(drop2.from + quarter * 3, quarter, [lines[1][0], lines[0][1]]);

        for (const section of [drop, drop2]) {
            for (let i = 15; i < section.bars; i += 16) {
                song.put("zap", section.from + i, 12, 4, 72, 110);
            }

            say(section.from + section.bars / 2 - 1);
        }

        land(song, outro.from, 0.7);
        drums(song, { from: outro.from, bars: outro.bars - 2 }, { beats: [{ kick: beat.kick, hats: beat.hats }] });
        rave(outro.from, outro.bars / 2, 88);
        song.lane("rave", "lowpass", [
            [intro.from, 300],
            [intro.from + half, 500],
            [build.from, 2400],
            [drop.from, 15000],
            [bridge.from, 900],
            [drop2.from, 15000],
            [outro.from, 6000],
            [outro.from + outro.bars, 300],
        ]);
        return {
            buses: [
                drumBus({ squeeze: 0.3, shave: 3 }),
                bassBus({ lufs: -14, ott: 0.45, duck: 0.85, release: 80 }),
                musicBus({ duck: 0.6 }),
            ],
            room: {
                model: "hall",
                size: 0.55,
                decay: 1.4,
                damp: 0.45,
                predelay: 10,
                highpass: 320,
                lowpass: 10000,
                level: -4,
            },
            lufs: -9.5,
        };
    },
};
