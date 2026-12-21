// "Tremor": an original dubstep track in E minor at 140 BPM with half-time drums. The notes first, then the
// sounds and the mix.
import { grid, type PartSetup } from "../compose";
import {
    bassBus,
    drum,
    drumBus,
    echo,
    musicBus,
    PALETTE,
    pump,
    singer,
    synth,
    VOICE_DIP,
    vocalChain,
} from "../palette";
import { type Lane, type Score, scoreSchema } from "../types";

const BPM = 140;
const BEAT_HZ = BPM / 60;
const INTRO = 0;
const BUILD = 8;
const DROP1 = 16;
const BREAK = 32;
const BUILD2 = 40;
const DROP2 = 44;
const OUTRO = 60;
const END = 66;

const names = [
    "kick",
    "snare",
    "clap",
    "hat",
    "openHat",
    "cymbal",
    "roll",
    "sub",
    "wobble",
    "growl",
    "pad",
    "stab",
    "pluck",
    "lead",
    "sweep",
    "siren",
    "down",
    "impact",
    "boom",
    "dive",
    "rewind",
] as const;
type PartName = (typeof names)[number];
const track = grid(BPM, names);
const { step: STEP, notes, put, at: t } = track;

interface Chord {
    /** The sub note. The mid basses play it an octave up. */
    root: number;
    tones: number[];
}
const CHORDS: Chord[] = [
    { root: 28, tones: [52, 55, 59, 64] },
    { root: 36, tones: [48, 55, 60, 64] },
    { root: 31, tones: [55, 59, 62, 67] },
    { root: 38, tones: [50, 57, 62, 66] },
];
const chordAt = (bar: number) => CHORDS[Math.floor(bar / 2) % 4];
/** The drops stay low: two phrases on E, then G, then A. */
const DROP_ROOTS = [28, 28, 31, 33];

// The tune, eight bars: [bar, step, length in steps, pitch].
const TUNE: [number, number, number, number][] = [
    [0, 0, 6, 71],
    [0, 6, 2, 74],
    [0, 8, 8, 76],
    [1, 0, 4, 74],
    [1, 4, 4, 71],
    [1, 8, 8, 67],
    [2, 0, 6, 72],
    [2, 6, 2, 71],
    [2, 8, 8, 67],
    [3, 0, 4, 64],
    [3, 4, 4, 67],
    [3, 8, 8, 69],
    [4, 0, 6, 71],
    [4, 6, 2, 74],
    [4, 8, 8, 79],
    [5, 0, 4, 78],
    [5, 4, 4, 74],
    [5, 8, 8, 71],
    [6, 0, 6, 69],
    [6, 6, 2, 71],
    [6, 8, 8, 74],
    [7, 0, 8, 66],
    [7, 8, 8, 69],
];

function tune(part: PartName, start: number, bars: number, velocity: number, shift = 0) {
    for (const [bar, step, steps, midi] of TUNE) {
        if (bar < bars) {
            put(part, start + bar, step, steps + 0.4, midi + shift, velocity + (step === 0 ? 8 : 0));
        }
    }
}

function chords(part: PartName, bar: number, velocity: number, steps = 32) {
    if (bar % 2 === 0) {
        for (const midi of chordAt(bar).tones) {
            put(part, bar, 0, steps, midi, velocity);
        }
    }
}

function arp(bar: number, velocity: number) {
    const { tones } = chordAt(bar);
    const order = [0, 1, 2, 3, 2, 1, 2, 1];

    for (let n = 0; n < 8; n++) {
        put("pluck", bar, n * 2, 2, tones[order[n]] + 12, n % 4 === 0 ? velocity + 14 : velocity);
    }
}

/**
 * One bass note of a drop bar. A wobble note names how many times the filter opens in one beat. A growl note
 * names the vowel it starts on and the vowel it ends on (0 a, 1 e, 2 i, 3 o).
 */
type Riff =
    | { voice: "wobble"; step: number; steps: number; shift: number; perBeat: number }
    | { voice: "growl"; step: number; steps: number; shift: number; from: number; to: number };
const wob = (step: number, steps: number, shift: number, perBeat: number): Riff => ({
    voice: "wobble",
    step,
    steps,
    shift,
    perBeat,
});
const talk = (step: number, steps: number, shift: number, from: number, to: number): Riff => ({
    voice: "growl",
    step,
    steps,
    shift,
    from,
    to,
});
const RIFFS = {
    call: [wob(0, 4, 0, 1), wob(4, 4, 0, 2), wob(8, 4, 0, 3), talk(12, 2, 12, 2, 3), talk(14, 2, 10, 3, 0)],
    answer: [talk(0, 3, 0, 0, 2), talk(3, 3, 0, 2, 0), wob(6, 2, 3, 4), wob(8, 6, 0, 4), wob(14, 2, 7, 8)],
    climb: [wob(0, 6, 0, 2), talk(6, 2, 12, 3, 1), talk(8, 2, 0, 0, 3), talk(10, 2, 0, 3, 0), wob(12, 4, 0, 6)],
    turn: [talk(0, 2, 0, 0, 2), talk(2, 2, 0, 2, 0), wob(4, 4, 0, 3), wob(8, 4, -2, 4)],
} satisfies Record<string, Riff[]>;
type RiffName = keyof typeof RIFFS;
const wobbleRate: [number, number][] = [];
const growlVowel: [number, number][] = [];

function bass(bar: number, root: number, riff: RiffName) {
    for (const note of RIFFS[riff]) {
        const at = t(bar) + note.step * STEP;
        const midi = root + 12 + note.shift;
        put("sub", bar, note.step, note.steps - 0.3, root + (note.shift === 12 ? 0 : note.shift), 112);
        put(note.voice, bar, note.step, note.steps - 0.25, midi, 112);

        if (note.voice === "wobble") {
            wobbleRate.push([at, BEAT_HZ * note.perBeat]);
        } else {
            growlVowel.push([at, note.from], [at + (note.steps - 0.4) * STEP, note.to]);
        }
    }
}

function drums(bar: number, options: { fill?: boolean; busy?: boolean } = {}) {
    const kicks = options.fill ? [0, 6] : bar % 4 === 3 ? [0, 6, 10, 14] : bar % 2 === 0 ? [0, 10] : [0, 3, 10];

    for (const step of kicks) {
        put("kick", bar, step, 3, 36, step === 0 ? 124 : 104);
    }

    put("snare", bar, 8, 4, 38, 126);

    if (options.fill) {
        for (const [step, steps] of [
            [12, 1],
            [13, 1],
            [14, 0.5],
            [14.5, 0.5],
            [15, 0.5],
            [15.5, 0.5],
        ]) {
            put("snare", bar, step, steps, 38, 84 + (step - 12) * 10);
        }
    }

    const every = options.busy ? 1 : 2;

    for (let step = 0; step < 16; step += every) {
        if (bar % 2 === 1 && step === 14) {
            put("openHat", bar, 14, 2, 46, 98);
        } else {
            put("hat", bar, step, 1, 42, step % 4 === 2 ? 110 : step % 2 === 0 ? 72 : 48);
        }
    }

    // A fast run of hats into the next bar, as a drummer does on the last beat.
    if (bar % 4 === 1 && !options.busy) {
        for (const step of [12.5, 13, 13.5]) {
            put("hat", bar, step, 0.5, 42, 58);
        }
    }
}

function build(start: number, bars: number) {
    const total = bars * 16 - 8;
    const rates = [4, 4, 2, 2, 1, 1, 0.5];
    let step = 0;

    while (step < total) {
        const progress = step / total;
        const gap = rates[Math.min(rates.length - 1, Math.floor(progress * rates.length))];
        put("roll", start, step, gap, 50 + Math.round(progress * 14), 46 + progress * 78);
        step += gap;
    }

    put("sweep", start, 0, bars * 16 - 8, 60, 110);
    put("siren", start, 0, bars * 16 - 8, 40, 90);
}

// Intro: pad, plucks and a low note. Hats come in after four bars.
for (let bar = INTRO; bar < BUILD; bar++) {
    chords("pad", bar, 84);
    arp(bar, 62);
    put("sub", bar, 0, 15.5, chordAt(bar).root, 40);

    if (bar >= 4) {
        for (let step = 0; step < 16; step += 2) {
            put("hat", bar, step, 1, 42, step % 4 === 2 ? 84 : 50);
        }
    }
}

// Build: the tune, a kick on every beat, the roll and the risers. The last half bar is empty but for the dive.
for (let bar = BUILD; bar < DROP1; bar++) {
    chords("pad", bar, 90);
    arp(bar, 74);

    if (bar < DROP1 - 1) {
        for (const step of [0, 4, 8, 12]) {
            put("kick", bar, step, 3, 36, 106);
        }

        for (let step = 0; step < 16; step += 2) {
            put("hat", bar, step, 1, 42, step % 4 === 2 ? 96 : 56);
        }
    }
}
tune("lead", BUILD, 8, 90, -12);
build(BUILD + 4, 4);
put("dive", DROP1 - 1, 8, 8, 60, 120);

function drop(start: number, order: RiffName[], second: boolean) {
    for (let bar = start; bar < start + 16; bar++) {
        const index = bar - start;
        const fill = index % 8 === 7;
        drums(bar, { fill, busy: second && index >= 8 });
        bass(bar, DROP_ROOTS[Math.floor(index / 2) % 4], fill ? "turn" : order[index % order.length]);

        if (second && index % 2 === 0) {
            for (const midi of chordAt(index).tones) {
                put("stab", bar, 0, 3, midi + 12, 108);
            }
        }
    }

    for (const bar of [start, start + 8]) {
        put("cymbal", bar, 0, 16, 49, 112);
        put("impact", bar, 0, 24, 36, bar === start ? 120 : 88);
    }

    put("boom", start, 0, 64, 60, 100);
    put("down", start, 0, 28, 60, 110);

    if (second) {
        tune("lead", start + 8, 8, 86, -12);
    }
}

drop(DROP1, ["call", "answer", "call", "climb"], false);

// Breakdown: no drums. Pad, plucks and the tune, then a short build and a rewind.
for (let bar = BREAK; bar < DROP2; bar++) {
    chords("pad", bar, 90);
    arp(bar, 78);
    put("sub", bar, 0, 15.5, chordAt(bar).root, 44);
}
tune("lead", BREAK, 8, 92, -12);
put("impact", BREAK, 0, 24, 36, 96);
put("cymbal", BREAK, 0, 16, 49, 90);
build(BUILD2, 4);
put("rewind", DROP2 - 1, 8, 8, 60, 118);

drop(DROP2, ["answer", "climb", "call", "answer"], true);

// Outro: pad, plucks and the tune once more, then the last chord.
for (let bar = OUTRO; bar < END - 2; bar++) {
    chords("pad", bar, 84);
    arp(bar, 66);
    put("sub", bar, 0, 15.5, chordAt(bar).root, 40);
}
tune("lead", OUTRO, 4, 84, -12);
put("impact", OUTRO, 0, 24, 36, 104);
put("cymbal", OUTRO, 0, 16, 49, 100);

for (const midi of CHORDS[0].tones) {
    put("pad", END - 2, 0, 30, midi, 80);
}
put("sub", END - 2, 0, 24, 28, 54);
put("impact", END - 2, 0, 24, 36, 90);

notes.clap = notes.snare;

/** A value that rises through each build and falls back for the next one. */
function rises(from: number, to: number): [number, number][] {
    return [
        [t(BUILD + 4), from],
        [t(DROP1) - STEP * 8, to],
        [t(DROP1), from],
        [t(BUILD2), from],
        [t(DROP2) - STEP * 8, to],
    ];
}

function falls(from: number, to: number): [number, number][] {
    return [DROP1, DROP2].flatMap((bar): [number, number][] => [
        [t(bar), from],
        [t(bar) + STEP * 28, to],
    ]);
}

const hold = (points: [number, number][]): Lane["points"] => (points.length > 0 ? points : [[0, 1]]);

// "Feel the ground moving now. Can you hear what is near? Let it go through your bones. Every night, hold on."
const WORDS = [
    "F IY L",
    "DH AH",
    "G R AW N D",
    "M UW",
    "V IH NG",
    "N AW",
    "K AE N",
    "Y UW",
    "HH IY R",
    "W AH T",
    "IH Z",
    "N IY R",
    "L EH T",
    "IH T",
    "G OW",
    "TH R UW",
    "Y AO R",
    "B OW N Z",
    "EH V",
    "R IY",
    "N AY T",
    "HH OW L D",
    "AA N",
];

const setup: Record<PartName, PartSetup> = {
    kick: PALETTE.kickHard,
    snare: PALETTE.snareFat,
    clap: PALETTE.clap,
    hat: { ...PALETTE.hat, trim: { peak: -4 } },
    openHat: { ...PALETTE.openHat, trim: { peak: -6 } },
    cymbal: PALETTE.crash,
    roll: PALETTE.roll,
    sub: { ...PALETTE.sub, trim: { peak: -17 } },
    wobble: {
        source: synth("wobble"),
        chain: [
            { kind: "phaser", rate: 0.23, depth: 1.4, centre: 1000, feedback: 0.45, mix: 0.35 },
            { kind: "drive", amount: 8, shape: "tube", mix: 0.6 },
        ],
        trim: { lufs: -14.5 },
        bus: "bass",
        lanes: [{ target: "lfoRate", points: hold(wobbleRate), hold: true }],
    },
    growl: {
        source: synth("growl"),
        chain: [
            { kind: "drive", amount: 10, shape: "fold", mix: 0.4 },
            { kind: "comb", frequency: 82.4, feedback: 0.55, damp: 0.3, mix: 0.3 },
        ],
        trim: { lufs: -14.5 },
        bus: "bass",
        lanes: [
            { target: "vowel", points: hold(growlVowel) },
            { target: "lfoRate", points: [[0, BEAT_HZ * 4]] },
        ],
    },
    pad: {
        ...PALETTE.pad,
        lanes: [
            {
                target: "lowpass",
                points: [
                    [0, 500],
                    [t(BUILD), 1800],
                    [t(DROP1) - 0.01, 9000],
                    [t(DROP1), 4000],
                    [t(BREAK), 9000],
                    [t(OUTRO), 9000],
                    [t(END), 500],
                ],
            },
        ],
    },
    stab: {
        source: synth("hoover"),
        chain: [echo(STEP, 0.25)],
        trim: { lufs: -21 },
        bus: "music",
        effects: { duck: pump(0.6), reverb: 0.3 },
    },
    pluck: {
        source: synth("pluck"),
        pan: 80,
        chain: [echo(STEP, 0.32, 0.45)],
        trim: { lufs: -23 },
        bus: "music",
        effects: { reverb: 0.35 },
    },
    lead: {
        source: singer(WORDS, { size: 1, layers: 3 }),
        chain: vocalChain(STEP, 0.3),
        trim: { lufs: -18 },
        effects: { duck: VOICE_DIP, reverb: 0.3 },
    },
    sweep: {
        ...PALETTE.sweep,
        lanes: [
            { target: "cutoff", points: rises(0, 5.5) },
            { target: "level", points: rises(-26, 0) },
        ],
    },
    siren: {
        ...PALETTE.siren,
        lanes: [
            { target: "pitch", points: rises(0, 24) },
            { target: "level", points: rises(-24, 0) },
        ],
    },
    down: {
        ...PALETTE.sweep,
        lanes: [
            { target: "cutoff", points: falls(5.5, 0) },
            { target: "level", points: falls(0, -30) },
        ],
    },
    impact: PALETTE.impact,
    // The bottom falls out: a tone that drops three octaves while the drums wait.
    boom: { ...PALETTE.impact, trim: { peak: -10 } },
    dive: {
        source: {
            kind: "synth",
            patch: {
                oscillators: [
                    { wave: "saw", unison: 3, detune: 18, width: 0.7, pitchEnvelope: { semitones: 36, decay: 0.45 } },
                    { wave: "sine", semitones: -12, pitchEnvelope: { semitones: 30, decay: 0.5 } },
                ],
                envelope: { attack: 0.004, decay: 1.2, sustain: 0.3, release: 0.1 },
                drive: 10,
            },
        },
        trim: { peak: -8 },
        effects: { highpass: 40, reverb: 0.2 },
    },
    rewind: {
        source: drum("zap", { reverse: true, decay: 5, root: 60 }),
        trim: { peak: -8 },
        effects: { reverb: 0.25 },
    },
};

/** An original dubstep track: half-time drums, a wobble bass whose speed changes note by note, and a growl. */
export function tremorScore(): Score {
    return scoreSchema.parse({
        key: "Tremor",
        title: "Tremor",
        bpm: BPM,
        seconds: t(END) + 4,
        end: t(END) + 2,
        parts: track.parts(setup),
        buses: [drumBus({ squeeze: 0.35 }), bassBus({ lufs: -15.5, ott: 0.5, release: 130 }), musicBus()],
        room: {
            model: "hall",
            size: 0.86,
            decay: 2.4,
            damp: 0.35,
            predelay: 22,
            highpass: 300,
            lowpass: 10000,
            level: -3,
        },
        master: { lufs: -9.5, peak: -1, limiter: true, clip: 2.5 },
    });
}
