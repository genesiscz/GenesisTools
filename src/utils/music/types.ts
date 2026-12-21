import { z } from "zod";

export const noteSchema = z.object({
    at: z.number().finite().min(0),
    duration: z.number().finite().positive(),
    midi: z.number().int().min(0).max(127),
    velocity: z.number().int().min(1).max(127),
});

const seconds = z.number().finite().min(0).max(60);
const hertz = z.number().finite().min(10).max(22000);

export const envelopeSchema = z.object({
    attack: seconds,
    decay: seconds,
    sustain: z.number().min(0).max(1),
    release: seconds,
});

const filterType = z.enum(["lowpass", "highpass", "bandpass", "notch"]);

const lfoShape = z.enum(["sine", "triangle", "saw", "square", "random"]);

export const oscillatorSchema = z.object({
    /** `table` reads the wavetable that `table.name` names. */
    wave: z.enum(["sine", "triangle", "saw", "square", "noise", "table"]),
    table: z
        .object({
            /** One of `tools music presets --tables`. */
            name: z.string().min(1),
            /** 0 to 1: the frame the oscillator reads. A `table` LFO or lane adds to it. */
            position: z.number().min(0).max(1).optional(),
            /** Starts `amount` away from the position and falls back in `decay` seconds, at each new note. */
            sweep: z.object({ amount: z.number().min(-1).max(1), decay: z.number().positive().max(10) }).optional(),
        })
        .optional(),
    /** Linear level, 1 by default. */
    level: z.number().min(0).max(8).optional(),
    semitones: z.number().min(-48).max(48).optional(),
    /** A fixed frequency in Hz. The note's pitch is ignored (drums). */
    fixed: hertz.optional(),
    unison: z.number().int().min(1).max(16).optional(),
    /** Total detune spread of the unison voices, in cents. */
    detune: z.number().min(0).max(200).optional(),
    /** Stereo spread of the unison voices, 0 to 1. */
    width: z.number().min(0).max(1).optional(),
    pulseWidth: z.number().min(0.05).max(0.95).optional(),
    /** A pitch drop: starts `semitones` above the pitch and falls back in `decay` seconds. */
    pitchEnvelope: z
        .object({ semitones: z.number().min(-60).max(60), decay: z.number().positive().max(10) })
        .optional(),
    /** Phase modulation of a sine by a sine at `ratio` times its frequency. `decay` lets the index fall. */
    fm: z
        .object({
            ratio: z.number().positive().max(32),
            index: z.number().min(0).max(40),
            decay: z.number().positive().max(10).optional(),
        })
        .optional(),
    /** Its own amplitude envelope. Without one the oscillator follows the patch envelope. */
    envelope: envelopeSchema.optional(),
    filter: z.object({ type: filterType, cutoff: hertz, q: z.number().min(0.3).max(30).optional() }).optional(),
});

export const patchSchema = z.object({
    oscillators: z.array(oscillatorSchema).min(1).max(8),
    envelope: envelopeSchema,
    filter: z
        .object({
            type: z.union([filterType, z.literal("vowel")]),
            /** Hz. Type "vowel" ignores it; cutoff modulation moves the formants instead. */
            cutoff: hertz,
            q: z.number().min(0.3).max(30).optional(),
            envelope: envelopeSchema.optional(),
            /** Octaves the envelope adds at its peak. */
            envelopeOctaves: z.number().min(-10).max(10).optional(),
            /** Octaves a full-velocity note adds. */
            velocityOctaves: z.number().min(-10).max(10).optional(),
            /** 0 to 1: how far the cutoff follows the note's pitch (around middle C). */
            keyTrack: z.number().min(0).max(1).optional(),
            /** Vowel position for type "vowel": 0 a, 1 e, 2 i, 3 o, 4 u. */
            vowel: z.number().min(0).max(4).optional(),
        })
        .optional(),
    lfos: z
        .array(
            z.object({
                target: z.enum(["cutoff", "pitch", "level", "vowel", "fm", "table"]),
                rate: z.number().positive().max(200),
                /** cutoff: octaves. pitch: semitones. level: 0 to 1. vowel: positions. fm: fraction of the index. table: frames, 0 to 1. */
                depth: z.number().min(-48).max(48),
                shape: lfoShape.optional(),
                /** Start the wave again at each new note. Otherwise it runs on score time. */
                retrigger: z.boolean().optional(),
            })
        )
        .max(4)
        .optional(),
    /** One voice for the whole part. Notes that touch do not start the envelope again. */
    mono: z.boolean().optional(),
    /** Seconds a mono voice takes to slide to the next pitch. */
    glide: z.number().min(0).max(5).optional(),
    /** Saturation before the filter, in dB of input gain. */
    drive: z.number().min(0).max(48).optional(),
    /** Output level in dB. */
    level: z.number().min(-60).max(24).optional(),
});

const eqBandSchema = z.object({
    type: z.enum(["peak", "lowshelf", "highshelf"]),
    frequency: hertz,
    gain: z.number().min(-24).max(24),
    q: z.number().min(0.1).max(20).optional(),
});

const driveSchema = z.object({
    amount: z.number().min(0).max(48),
    shape: z.enum(["tanh", "hard", "fold", "tube"]).optional(),
    mix: z.number().min(0).max(1).optional(),
});
const crushSchema = z.object({
    bits: z.number().min(2).max(16).optional(),
    hold: z.number().int().min(1).max(64).optional(),
});
const compressorSchema = z.object({
    threshold: z.number().min(-60).max(0),
    ratio: z.number().min(1).max(40),
    attack: z.number().positive().max(500),
    release: z.number().positive().max(5000),
    makeup: z.number().min(-24).max(24).optional(),
    /** 0 to 1. Under 1 the squeezed signal is mixed under the untouched one (parallel compression). */
    mix: z.number().min(0).max(1).optional(),
});
const delaySchema = z.object({
    time: z.number().positive().max(4),
    feedback: z.number().min(0).max(0.95),
    mix: z.number().min(0).max(1),
    pingPong: z.boolean().optional(),
    lowpass: hertz.optional(),
    /** 0 to 1: how far the echoes step back while the sound itself plays. A sung line stays clear, and the gaps ring. */
    duck: z.number().min(0).max(1).optional(),
});
const hallShape = {
    /** Seconds until the tail is 60 dB down. */
    decay: z.number().positive().max(30),
    /** 0 to 1: how far apart the walls stand. */
    size: z.number().min(0).max(1).optional(),
    damp: z.number().min(0).max(1).optional(),
    predelay: z.number().min(0).max(500).optional(),
    highpass: hertz.optional(),
    lowpass: hertz.optional(),
    /** 0 to 1: how much of the tail comes back an octave up. */
    shimmer: z.number().min(0).max(1).optional(),
};
const share = z.number().min(0).max(1);
/** A movement over score time. `depth` is in octaves. */
const sweepSchema = z.object({
    rate: z.number().positive().max(60),
    depth: z.number().min(-8).max(8),
    shape: z.enum(["sine", "triangle", "saw", "square"]).optional(),
});

/**
 * One device of a `chain`. A chain runs in the order it is written, and may hold the same device twice, so a sound can
 * be driven, filtered and driven again.
 */
export const deviceSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("filter"),
        type: filterType,
        cutoff: hertz,
        q: z.number().min(0.3).max(30).optional(),
        /** Moves the cutoff over score time. */
        lfo: sweepSchema.optional(),
        /** Octaves the cutoff opens with the level of the signal. */
        follow: z.number().min(-8).max(8).optional(),
    }),
    z.object({ kind: z.literal("eq"), bands: z.array(eqBandSchema).min(1).max(8) }),
    driveSchema.extend({ kind: z.literal("drive") }),
    crushSchema.extend({ kind: z.literal("crush") }),
    compressorSchema.extend({ kind: z.literal("compressor") }),
    /** Three bands that are each pushed up when quiet and down when loud: the dense, bright sound of modern basses. */
    z.object({
        kind: z.literal("ott"),
        depth: share,
        low: z.number().min(-24).max(24).optional(),
        mid: z.number().min(-24).max(24).optional(),
        high: z.number().min(-24).max(24).optional(),
    }),
    /** Louder or softer hits, and longer or shorter tails, in dB. The level of the sound does not matter. */
    z.object({
        kind: z.literal("transient"),
        attack: z.number().min(-18).max(18),
        sustain: z.number().min(-24).max(18).optional(),
    }),
    z.object({
        kind: z.literal("phaser"),
        stages: z.number().int().min(2).max(12).optional(),
        centre: hertz.optional(),
        rate: z.number().positive().max(20),
        depth: z.number().min(0).max(5),
        feedback: z.number().min(-0.95).max(0.95).optional(),
        mix: share.optional(),
    }),
    z.object({
        kind: z.literal("chorus"),
        rate: z.number().positive().max(10),
        /** Milliseconds the read heads move. */
        depth: z.number().min(0).max(12),
        mix: share,
    }),
    /** A short tuned echo: a pipe or string at `frequency`, or a flanger with an `lfo`. */
    z.object({
        kind: z.literal("comb"),
        frequency: z.number().min(20).max(8000),
        feedback: z.number().min(-0.98).max(0.98),
        damp: share.optional(),
        mix: share,
        lfo: sweepSchema.optional(),
    }),
    z.object({ kind: z.literal("ring"), frequency: z.number().min(0.1).max(12000), mix: share }),
    delaySchema.extend({ kind: z.literal("delay") }),
    z.object({
        kind: z.literal("hall"),
        ...hallShape,
        /** Level of the tail against the sound, 0 to 2. */
        mix: z.number().min(0).max(2),
        /** Milliseconds after a hit until the tail is cut (the gated snare of the eighties). */
        gate: z.number().positive().max(2000).optional(),
    }),
    /** Opens on `x` and closes on `.`, one character per `step` seconds, from the start of the score. */
    z.object({
        kind: z.literal("gate"),
        pattern: z.string().regex(/^[x.]+$/, "A gate pattern holds only x and ."),
        step: z.number().positive().max(8),
        depth: share.optional(),
        smooth: z.number().positive().max(200).optional(),
    }),
    /** An old machine: the pitch drifts, the top rolls off, the peaks round. */
    z.object({
        kind: z.literal("tape"),
        wow: share,
        drive: z.number().min(0).max(24).optional(),
        lowpass: hertz.optional(),
    }),
    /** Cuts the top `over` dB of the peaks and brings the rest up by as much. */
    z.object({ kind: z.literal("clip"), over: z.number().min(0).max(18) }),
    z.object({ kind: z.literal("width"), amount: z.number().min(0).max(3), monoBelow: hertz.optional() }),
    z.object({ kind: z.literal("gain"), db: z.number().min(-60).max(36) }),
]);

const chainSchema = z.array(deviceSchema).max(24);

/** The effect chain of one part, applied in this order. Times are in milliseconds, except the delay time. */
export const effectsSchema = z.object({
    highpass: hertz.optional(),
    lowpass: hertz.optional(),
    eq: z.array(eqBandSchema).max(8).optional(),
    /** Saturation. `amount` is dB of input gain; the level after it matches the level before. */
    drive: driveSchema.optional(),
    crush: crushSchema.optional(),
    compressor: compressorSchema.optional(),
    delay: delaySchema.optional(),
    /** Side level: 0 is mono, 1 leaves the image, more is wider. */
    width: z.number().min(0).max(3).optional(),
    /** Keep everything below this frequency in the centre. */
    monoBelow: hertz.optional(),
    /** Pull the level down at each note start of the named parts (sidechain). */
    duck: z
        .object({
            by: z.array(z.string()).min(1),
            depth: z.number().min(0).max(1),
            attack: z.number().min(0).max(200).optional(),
            hold: z.number().min(0).max(1000).optional(),
            release: z.number().positive().max(5000),
        })
        .optional(),
    /** Send level into the shared room. */
    reverb: z.number().min(0).max(2).optional(),
    /** Output gain in dB. */
    gain: z.number().min(-60).max(24).optional(),
});

export const SYNTH_LANES = ["cutoff", "pitch", "vowel", "fm", "lfoRate", "table"] as const;

/**
 * A parameter that moves over score time. Synth lanes add to the patch: cutoff in octaves, pitch in semitones,
 * vowel in positions, fm as a fraction of the index, lfoRate as a factor, table in frames (0 to 1). Part lanes: level
 * in dB, lowpass and highpass in Hz.
 */
export const laneSchema = z.object({
    target: z.enum([...SYNTH_LANES, "level", "lowpass", "highpass"]),
    /** Breakpoints `[seconds, value]`, in time order: a lane reads them from the front. */
    points: z
        .array(z.tuple([z.number().finite().min(0), z.number().finite()]))
        .min(1)
        .refine((points) => points.every((point, index) => index === 0 || points[index - 1][0] <= point[0]), {
            message: "Lane points must be in time order",
        }),
    /** Keep each value until the next point instead of a straight line between them. */
    hold: z.boolean().optional(),
});

/** One shared room that parts send into with `effects.reverb`. */
export const roomSchema = z.object({
    /** `comb` is the first, plainer room. `hall` has a dense tail that moves, and reads `decay` and `shimmer`. */
    model: z.enum(["comb", "hall"]).optional(),
    /** hall: seconds until the tail is 60 dB down. */
    decay: z.number().positive().max(30).optional(),
    /** hall: 0 to 1, how much of the tail comes back an octave up. */
    shimmer: z.number().min(0).max(1).optional(),
    /** 0 to 1: the length of the tail. */
    size: z.number().min(0).max(1),
    /** 0 to 1: how fast the high end of the tail dies. */
    damp: z.number().min(0).max(1),
    /** Milliseconds before the room answers. */
    predelay: z.number().min(0).max(500).optional(),
    highpass: hertz.optional(),
    lowpass: hertz.optional(),
    /** Return level in dB. */
    level: z.number().min(-60).max(24).optional(),
});

export const MIN_LUFS = -36;
export const MAX_LUFS = -6;

export const masterSchema = z.object({
    /** Integrated loudness target. A command-line target wins over it. */
    lufs: z.number().min(MIN_LUFS).max(MAX_LUFS).optional(),
    /** True-peak ceiling in dB. */
    peak: z.number().min(-12).max(-0.5).optional(),
    /** Reach the target through a clipper and a limiter. Without it a score that is too dynamic is refused. */
    limiter: z.boolean().default(false),
    /** How many dB over the ceiling the clipper passes on to the limiter. */
    clip: z.number().min(0).max(12).optional(),
    /**
     * With the limiter: keep the low end near the level of the rest, and ship under the loudness target instead
     * of a master that the limiter crushed. The render result names what the guard did.
     */
    guard: z.boolean().default(true),
    /** Devices on the whole mix, before the clipper and the limiter. */
    chain: chainSchema.optional(),
});

/** Bars of sixteen steps for a `break` source: X loud, x normal, o soft, a dot is a rest. */
const grooveBarSchema = z.partialRecord(
    z.enum(["kick", "snare", "hat", "openHat", "ride", "crash", "tom", "tambourine", "rim"]),
    z.string().regex(/^[Xxo.]{16}$/, "A groove bar has 16 steps of X, x, o or .")
);

/** Where a part's sound comes from. */
export const sourceSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("soundfont"),
        program: z.number().int().min(0).max(127),
        percussion: z.boolean().default(false),
    }),
    z.object({
        kind: z.literal("synth"),
        /** A preset name (`tools music presets`) or a whole patch. */
        patch: z.union([z.string().min(1), patchSchema]),
    }),
    z.object({
        kind: z.literal("sample"),
        /** A path to an audio file of your own, or the name of an installed sample (`sonic-pi/bd_tek.flac`). */
        file: z.string().min(1),
        /**
         * hit: every note plays the whole file. pitched: the note moves the speed around `root`, and the note
         * length gates it. slices: the file is cut in `slices` equal parts, and note 36 plays the first.
         */
        mode: z.enum(["hit", "pitched", "slices"]).default("hit"),
        root: z.number().int().min(0).max(127).default(60),
        /** Note 36 plays the first slice and note 127 the 92nd, so a part cannot address more. */
        slices: z.number().int().min(1).max(92).default(16),
        /** Speed factor. Score bpm divided by loop bpm fits a loop to the score. */
        speed: z.number().positive().max(8).default(1),
    }),
    /** One drum, made by a program. Every hit is a new take, and a soft hit is a darker sound, not a quieter copy. */
    z.object({
        kind: z.literal("drum"),
        /** One of `tools music drums`, such as `snare.crack`. */
        voice: z.string().min(1),
        /** Semitones. */
        tune: z.number().min(-36).max(36).default(0),
        /** Length factor. */
        decay: z.number().min(0.1).max(8).default(1),
        /** -1 dark to 1 bright. */
        bright: z.number().min(-1).max(1).default(0),
        /** Level factor of the first milliseconds. */
        snap: z.number().min(0).max(3).default(1),
        /** 0 to 1: how much one hit differs from the next. */
        vary: z.number().min(0).max(1).default(0.35),
        /** With a root, the note moves the pitch around it (a tom fill). Without one the note's pitch is ignored. */
        root: z.number().int().min(0).max(127).optional(),
        /** Play each hit backwards, so that it ends where the note ends. */
        reverse: z.boolean().default(false),
    }),
    /** A drummer, a room and a tape machine, made by a program, then cut in sixteenths: note 36 plays the first. */
    z.object({
        kind: z.literal("break"),
        /** One of `tools music drums`, or bars of your own. */
        groove: z.union([z.string().min(1), z.array(grooveBarSchema).min(1).max(5)]),
        kit: z.string().min(1).default("dusty"),
        /** The tempo the drummer played at. The score's tempo speeds the tape up, and the pitch goes with it. */
        bpm: z.number().min(60).max(240).default(138),
        /** 0 to 1: how much of the room the microphones hear. */
        room: z.number().min(0).max(1).default(0.35),
        /** 0 to 1: tape drive, lost top end and crackle. */
        grit: z.number().min(0).max(1).default(0.45),
        take: z.number().int().min(0).max(9999).default(1),
    }),
    /** A voice made by a program: one syllable per note. */
    z.object({
        kind: z.literal("singer"),
        /** Syllables in ARPABET, one for each note in turn, such as "F AO L" and "IH NG". */
        words: z.array(z.string().min(1)).min(1).max(512),
        /** Length of the throat: 0.85 is a low voice, 1.15 a high one. */
        size: z.number().min(0.6).max(1.6).default(1.1),
        breath: z.number().min(0).max(1).default(0.25),
        vibrato: z.number().min(0).max(1).default(0.4),
        /** Seconds to slide between notes. */
        glide: z.number().min(0).max(1).default(0.05),
        /** Takes sung on top of each other. */
        layers: z.number().int().min(1).max(8).default(2),
        /** Stereo spread of the layers. */
        spread: z.number().min(0).max(1).default(0.6),
    }),
]);

const looseObject = z.record(z.string(), z.unknown());

/** Scores written before 2026-11-15 hold `program` and `percussion` flat on the part. */
export function migratePart(raw: unknown): unknown {
    const part = looseObject.safeParse(raw);

    if (!part.success || "source" in part.data || part.data.program === undefined) {
        return raw;
    }

    const { program, percussion, ...rest } = part.data;
    return { ...rest, source: { kind: "soundfont", program, percussion: percussion ?? false } };
}

/**
 * The level a stem is brought to after its `chain`, so a sound can change and the mix stays as it was. `lufs` is the
 * loudness it reaches in its loud moments, also when it plays seldom. `peak` is its highest sample in dB, for drums.
 */
const trimSchema = z.union([
    z.object({ lufs: z.number().min(-60).max(0) }).strict(),
    z.object({ peak: z.number().min(-60).max(6) }).strict(),
]);

export const partSchema = z.preprocess(
    migratePart,
    z.object({
        name: z.string(),
        source: sourceSchema,
        volume: z.number().int().min(1).max(127).default(100),
        pan: z.number().int().min(0).max(127).default(64),
        notes: z.array(noteSchema),
        /** Devices in the order you write them, before `effects`. */
        chain: chainSchema.optional(),
        trim: trimSchema.optional(),
        effects: effectsSchema.optional(),
        lanes: z.array(laneSchema).max(8).optional(),
        /** The bus this part plays into. Without one it plays into the mix. */
        bus: z.string().min(1).optional(),
    })
);

/** Parts that are treated together, such as all drums through one compressor. Its fields work as they do on a part. */
export const busSchema = z.object({
    name: z.string().min(1),
    chain: chainSchema.optional(),
    trim: trimSchema.optional(),
    effects: effectsSchema.optional(),
    lanes: z.array(laneSchema).max(8).optional(),
});

export const MAX_PARTS = 64;

export const scoreSchema = z
    .object({
        key: z.string().min(1),
        title: z.string().min(1),
        bpm: z.number().finite().min(20).max(400),
        seconds: z.number().finite().positive().max(3600),
        end: z.number().finite().positive(),
        parts: z.array(partSchema).min(1).max(MAX_PARTS),
        buses: z.array(busSchema).max(8).optional(),
        room: roomSchema.optional(),
        master: masterSchema.optional(),
    })
    .superRefine((score, context) => {
        if (score.end > score.seconds) {
            context.addIssue({ code: "custom", path: ["end"], message: "Written end exceeds score duration" });
        }

        const names = new Set(score.parts.map((part) => part.name));
        const buses = new Set<string>();

        for (const [busIndex, bus] of (score.buses ?? []).entries()) {
            if (buses.has(bus.name)) {
                context.addIssue({
                    code: "custom",
                    path: ["buses", busIndex, "name"],
                    message: `Two buses are named ${bus.name}`,
                });
            }

            buses.add(bus.name);

            for (const name of bus.effects?.duck?.by ?? []) {
                if (!names.has(name)) {
                    context.addIssue({
                        code: "custom",
                        path: ["buses", busIndex, "effects", "duck", "by"],
                        message: `Duck names an unknown part: ${name}`,
                    });
                }
            }

            if (bus.effects?.reverb && !score.room) {
                context.addIssue({
                    code: "custom",
                    path: ["buses", busIndex, "effects", "reverb"],
                    message: "A reverb send needs score.room",
                });
            }

            for (const [laneIndex, lane] of (bus.lanes ?? []).entries()) {
                if (SYNTH_LANES.some((target) => target === lane.target)) {
                    context.addIssue({
                        code: "custom",
                        path: ["buses", busIndex, "lanes", laneIndex, "target"],
                        message: `Lane ${lane.target} needs a synth source`,
                    });
                }
            }
        }

        for (const [partIndex, part] of score.parts.entries()) {
            for (const [noteIndex, note] of part.notes.entries()) {
                if (note.at + note.duration > score.seconds + 0.000001) {
                    context.addIssue({
                        code: "custom",
                        path: ["parts", partIndex, "notes", noteIndex],
                        message: "Note extends past score duration",
                    });
                }
            }

            if (part.bus && !buses.has(part.bus)) {
                context.addIssue({
                    code: "custom",
                    path: ["parts", partIndex, "bus"],
                    message: `Part names an unknown bus: ${part.bus}`,
                });
            }

            for (const name of part.effects?.duck?.by ?? []) {
                if (!names.has(name)) {
                    context.addIssue({
                        code: "custom",
                        path: ["parts", partIndex, "effects", "duck", "by"],
                        message: `Duck names an unknown part: ${name}`,
                    });
                }
            }

            if (part.effects?.reverb && !score.room) {
                context.addIssue({
                    code: "custom",
                    path: ["parts", partIndex, "effects", "reverb"],
                    message: "A reverb send needs score.room",
                });
            }

            for (const [laneIndex, lane] of (part.lanes ?? []).entries()) {
                if (part.source.kind !== "synth" && SYNTH_LANES.some((target) => target === lane.target)) {
                    context.addIssue({
                        code: "custom",
                        path: ["parts", partIndex, "lanes", laneIndex, "target"],
                        message: `Lane ${lane.target} needs a synth source`,
                    });
                }
            }
        }
    });

export type Score = z.infer<typeof scoreSchema>;
export type Note = z.infer<typeof noteSchema>;
export type ScorePart = Score["parts"][number];
export type Source = z.infer<typeof sourceSchema>;
export type SampleSource = Extract<Source, { kind: "sample" }>;
export type DrumSource = Extract<Source, { kind: "drum" }>;
export type BreakSource = Extract<Source, { kind: "break" }>;
export type SingerSource = Extract<Source, { kind: "singer" }>;
export type GrooveBar = z.infer<typeof grooveBarSchema>;
export type Device = z.infer<typeof deviceSchema>;
export type Trim = z.infer<typeof trimSchema>;
export type Bus = z.infer<typeof busSchema>;
export type ScoreInput = z.input<typeof scoreSchema>;
export type Envelope = z.infer<typeof envelopeSchema>;
export type Oscillator = z.infer<typeof oscillatorSchema>;
export type Patch = z.infer<typeof patchSchema>;
export type Lfo = NonNullable<Patch["lfos"]>[number];
export type Effects = z.infer<typeof effectsSchema>;
export type EqBand = NonNullable<Effects["eq"]>[number];
export type Lane = z.infer<typeof laneSchema>;
export type Room = z.infer<typeof roomSchema>;
export type Master = z.infer<typeof masterSchema>;

export interface AudioMeasurement {
    file: string;
    seconds: number;
    lufs: number;
    truePeakDb: number;
    rmsDb: { low: number | null; mid: number | null; high: number | null };
    sha256: string;
}

export interface Placement {
    trim: number;
    delay: number;
    fadeOutAt: number;
}

export interface MixOptions {
    video: string;
    music: string;
    output: string;
    end: number;
    volume?: number;
    fadeIn?: number;
    fadeOut?: number;
    duck?: boolean;
    threshold?: number;
    ratio?: number;
    attackMs?: number;
    releaseMs?: number;
    overwrite?: boolean;
}
