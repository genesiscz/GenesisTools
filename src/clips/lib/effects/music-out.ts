import { basename } from "node:path";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type FactOf, factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { hasMusic, musicSpans, secondsOf } from "../voice";

/** The movie's own sound in the editor's list of sounds. */
export const MOVIE_SOUND = "movie-0";
/** With more music left than this share the file did not do its work, and with less speech it hurt the voice. */
const MUSIC_LEFT = 0.6;
const SPEECH_KEPT = 0.85;

const percent = (value: number) => `${Math.round(value * 100)} %`;

const PARAMS = defineParams([
    {
        id: "loud",
        label: "How loud the voice is",
        kind: "number",
        min: 0.2,
        max: 2,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
        help: "The music and the game are one sound, so they go together.",
    },
]);

const separated = defineFact<FactOf<"voice">>({
    id: "voice-without-music",
    phrase: "music plays, and the voice could be taken out of it without harm",
    none: ({ facts }) => {
        const [voice] = factsOf(facts, "voice");
        return !hasMusic(facts)
            ? "no music plays in this clip"
            : voice
              ? "the voice could not be taken out of the music well enough"
              : "nobody has taken the voice out of the sound yet";
    },
    find({ facts }) {
        const [voice] = factsOf(facts, "voice");
        const isGood =
            voice &&
            hasMusic(facts) &&
            voice.music.after <= voice.music.before * MUSIC_LEFT &&
            voice.speech.after >= voice.speech.before * SPEECH_KEPT;

        if (!isGood) {
            return [];
        }

        const seconds = secondsOf(musicSpans(facts));
        return [
            {
                fromSec: 0,
                toSec: facts.durationSec,
                peakSec: 0,
                score: Math.min(1, 0.4 + 0.35 * voice.music.before + 0.25 * Math.min(1, seconds / facts.durationSec)),
                sure: 0.8,
                say: `music sounds for about ${seconds.toFixed(0)} s and a platform can mute or block the clip for it`,
                data: voice,
            },
        ];
    },
});

export class MusicOut extends ClipEffect<typeof PARAMS> {
    readonly id = "music-out";
    readonly title = "Music out, voice in";
    readonly about =
        "The clip plays only the voice, because known music can take it down. The game goes with the music.";
    readonly group = "sound";
    readonly worth = 0.9;
    readonly offAtFirst = true;
    readonly whyOff = "The sound of the game goes with the music.";
    readonly params = PARAMS;
    readonly when = separated;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts }: Scene): Built | Refused {
        const voice = separated.of(moment) ?? factsOf(facts, "voice")[0];

        if (!voice) {
            return refuse("nobody has taken the voice out of the sound yet");
        }

        const quieter = voice.restDb
            ? ` The parts without speech are ${Math.round(voice.restDb.before - voice.restDb.after)} dB quieter.`
            : "";
        return {
            ops: [
                {
                    op: "audioLane",
                    id: MOVIE_SOUND,
                    file: basename(voice.file),
                    name: "Voice only",
                    ...(own.loud === 1 ? {} : { volume: own.loud }),
                },
            ],
            does: "Play only the voice",
            note: `The sound classifier hears music with ${percent(voice.music.before)} before and ${percent(voice.music.after)} after, and speech with ${percent(voice.speech.before)} and ${percent(voice.speech.after)}.${quieter} Game sounds and laughter get weaker too, so listen to it once.`,
            fromSec: 0,
            toSec: facts.durationSec,
        };
    }
}

export const musicOut = new MusicOut();
