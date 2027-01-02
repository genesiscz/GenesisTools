import { missingLayerSentence } from "@genesiscz/utils/recording-editor/layer-files";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { EFFECTS } from "../../director";
import { APPS_LUFS, MOST_GAIN_DB } from "../../export-loudness";
import { factsOf } from "../../facts";
import { isHeard } from "../../heard-words";
import type { Proposal } from "../../proposals";
import { clipSecondAt, lengthOf, piecesOf, playingsOf, playsAt, STILL_SPEED } from "../clock";
import { isWholeClip, titleOf } from "../on-screen";
import { quietParts } from "../sound";
import { changeOf, type Evidence, SOUND_STEP_SEC } from "./evidence";
import type { Finding } from "./finding";

const LOUD = { least: -20, low: -17, high: -10 };
const PEAK_DB = -0.3;
const LONG_QUIET_SEC = 2.5;
const FIRST_SEC = 1;
const QUIET_START_DB = -38;
const CALM_START = 0.8;
const MOST_AT_ONCE = 2;

/** The most that the editor lifts a sound: 200%, which is 6 dB. */
const MOST_VOLUME = 2;

/** Room above the highest peak, because an app encodes the sound once more and that moves the peaks. */
const HEADROOM_DB = -1;

/**
 * The volume that brings the RESULT to the target without a peak that distorts. The editor's own "normalize" measures
 * the whole movie and looks at no peak.
 */
function volumeFor(
    project: Evidence["project"],
    { lufs, peakDb }: { lufs: number; peakDb: number }
): Pick<Finding, "repair" | "advice"> {
    const now = project.audio.volume;
    const gainDb = Math.min(APPS_LUFS - lufs, HEADROOM_DB - peakDb);
    const volume = Math.round(Math.min(MOST_VOLUME, now * 10 ** (gainDb / 20)) * 100) / 100;
    const reached = Math.round((lufs + 20 * Math.log10(volume / now)) * 10) / 10;

    // A quiet clip whose peaks nearly touch the limit is no clip to make quieter still.
    const isAtLimit = gainDb < 0 && lufs < LOUD.low;

    if (isAtLimit || Math.abs(volume - now) < 0.04) {
        return { advice: "It is as loud as its loudest moment allows: allow() it, or take another part" };
    }

    const ops: EditOp[] = [{ op: "volume", volume }];
    const say =
        Math.abs(reached - APPS_LUFS) < 0.6
            ? `brings it to ${APPS_LUFS} LUFS`
            : volume > now
              ? `makes it as loud as it can be without distortion, about ${reached} LUFS`
              : `takes ${(lufs - reached).toFixed(1)} dB off, so that its loudest moment does not distort`;
    return { repair: { say, ops } };
}

/** What the export cannot make good: a sound of nearly nothing, and a volume that somebody turned up until it breaks. */
function afterExport(project: Evidence["project"], { lufs, peakDb }: { lufs: number; peakDb: number }): Finding[] {
    const missing = APPS_LUFS - MOST_GAIN_DB - lufs;
    return [
        ...(missing > 0
            ? [
                  {
                      rule: "too-quiet",
                      playsSec: 0,
                      sees: `The sound is very quiet: ${lufs} LUFS. The export lifts it by ${MOST_GAIN_DB} dB, and it is still quieter than other posts`,
                      weight: "fix" as const,
                      advice: "Listen whether anybody speaks here: sound() shows where",
                  },
              ]
            : []),
        ...(project.audio.volume > 1 && peakDb > PEAK_DB
            ? [
                  {
                      rule: "too-loud",
                      playsSec: 0,
                      sees: `The volume is turned up to ${Math.round(project.audio.volume * 100)}%, and the loudest moments distort`,
                      weight: "fix" as const,
                      repair: {
                          say: "takes the volume back; the export makes the clip loud enough by itself",
                          ops: [{ op: "volume" as const, volume: 1 }],
                      },
                  },
              ]
            : []),
    ];
}

export function loudness({ loudness: heard, project, exportEvens }: Evidence): Finding[] {
    if (!heard) {
        return [
            {
                rule: "no-sound",
                playsSec: 0,
                sees: "The clip has no sound",
                weight: "stops",
                advice: "Look at sound()",
            },
        ];
    }

    if (exportEvens) {
        return afterExport(project, heard);
    }

    const { lufs, peakDb } = heard;
    const quiet = lufs < LOUD.low;
    const loud = lufs > LOUD.high || peakDb > PEAK_DB;
    const answer = volumeFor(project, heard);
    // A little quiet and already at its limit: nobody can do anything about it, and nobody has to.
    const isFine = quiet && lufs >= LOUD.least && !answer.repair;
    return (quiet || loud) && !isFine
        ? [
              {
                  rule: quiet ? "too-quiet" : "too-loud",
                  playsSec: 0,
                  sees: quiet
                      ? `The sound is quiet: ${lufs} LUFS, and the platforms play at about ${APPS_LUFS}`
                      : `The sound is at its limit and can distort: ${lufs} LUFS, highest peak ${peakDb} dB`,
                  weight: lufs < LOUD.least ? "fix" : "taste",
                  ...answer,
              },
          ]
        : [];
}

const LONG_PAUSE_SEC = 2;

/** A menu over the game: nothing happens there, so only what he says can hold a viewer. */
export function gamePaused({ project, pauses }: Pick<Evidence, "project" | "pauses">): Finding[] {
    return pauses.flatMap(({ fromSec, toSec }): Finding[] => {
        const [shown] = playingsOf(project, fromSec, toSec);
        const seconds = shown ? shown.toSec - shown.fromSec : 0;
        return seconds >= LONG_PAUSE_SEC
            ? [
                  {
                      rule: "game-paused",
                      playsSec: (shown.fromSec + shown.toSec) / 2,
                      toPlaysSec: shown.toSec,
                      sees: `The game is on pause for ${seconds.toFixed(1)} s, from ${fromSec.toFixed(1)} on`,
                      weight: "taste",
                      advice: `Cut it when he says nothing worth it there: cut(${fromSec.toFixed(1)}, ${toSec.toFixed(1)}). Else give him the picture: layout("camera-wide", { at: ${((fromSec + toSec) / 2).toFixed(1)} })`,
                  },
              ]
            : [];
    });
}

/** Parts that the movie of the clip lost: nothing is heard there and the picture stands. */
export function lostMovie({ lost, project }: Evidence): Finding[] {
    return lost
        ? [{ rule: "movie-lost", playsSec: playsAt(project, lost.atSec) ?? 0, sees: lost.say, weight: "fix" }]
        : [];
}

/** A picture that somebody put over the clip, and whose file was moved or deleted since. */
export function goneFiles({ gone, project }: Evidence): Finding[] {
    return gone.map((layer) => ({
        rule: "file-gone",
        playsSec: playsAt(project, layer.startUs / 1e6) ?? 0,
        sees: missingLayerSentence(layer),
        weight: "fix",
        repair: { say: "takes its place out of the clip", ops: [{ op: "layerRemove", id: layer.id }] },
    }));
}

/** Seconds in which nothing is heard. One with an effect in it is meant. */
export function silence({ levels, project, proposals }: Evidence): Finding[] {
    const taken = proposals.filter((item) => item.state === "accepted");
    return quietParts(levels, SOUND_STEP_SEC)
        .filter((part) => part.to - part.from >= LONG_QUIET_SEC)
        .map((part) => ({
            ...part,
            fromClip: clipSecondAt(project, part.from),
            toClip: clipSecondAt(project, part.to - 0.01),
        }))
        .filter(
            ({ fromClip, toClip }) =>
                !taken.some((item) => !isWholeClip(item, project) && item.atSec < toClip && item.toSec > fromClip)
        )
        .map(
            ({ from, to, fromClip, toClip }): Finding => ({
                rule: "silence",
                playsSec: (from + to) / 2,
                toPlaysSec: to,
                sees: `Nothing is heard for ${(to - from).toFixed(1)} s, from ${fromClip.toFixed(1)} on`,
                weight: to - from > 4 ? "fix" : "taste",
                ...(toClip > fromClip + 1
                    ? {
                          repair: {
                              say: "leaves half a second of it",
                              ops: [{ op: "cut", from: fromClip + 0.25, to: toClip - 0.25 }],
                          },
                      }
                    : {}),
            })
        );
}

/** Whether anything holds a viewer in the first second: a voice, a movement, a text or a large face. */
export function firstSecond({ frames, levels, texts, faces, project }: Evidence): Finding[] {
    const first = frames.filter(({ atSec }) => atSec <= FIRST_SEC);
    const change = Math.max(0, ...first.slice(1).map((frame, index) => changeOf(first[index].light, frame.light)));
    const loudest = Math.max(-90, ...levels.slice(0, FIRST_SEC / SOUND_STEP_SEC));
    const starts = clipSecondAt(project, 0.5) * 1e6;
    const text = texts.some(({ note }) => note.startUs <= starts && note.endUs > starts);
    const face = (faces ?? []).some(({ atSec, box }) => atSec <= FIRST_SEC && box.height > 0.16);
    const lacks = [
        ...(loudest < QUIET_START_DB ? ["nothing is heard"] : []),
        ...(change < CALM_START ? ["nothing moves"] : []),
        ...(text ? [] : ["no text says what comes"]),
        ...(face ? [] : ["no face is close"]),
    ];
    return lacks.length < 3
        ? []
        : [
              {
                  rule: "weak-start",
                  playsSec: 0.5,
                  sees: `The first second holds nobody: ${lacks.join(", ")}`,
                  weight: loudest < QUIET_START_DB && change < CALM_START ? "fix" : "taste",
                  advice: "Start later with trim(), write a hook with text(), or play the best second first (three-hooks)",
              },
          ];
}

/** More effects at one time than a viewer can follow. */
export function tooMuch({ proposals, project }: Evidence): Finding[] {
    const quiet = new Set(EFFECTS.filter((effect) => effect.guard).map(({ id }) => id));
    const taken = proposals.filter(
        (item) =>
            item.state === "accepted" &&
            item.ops.length > 0 &&
            !quiet.has(item.effect) &&
            item.effect !== "acting-captions" &&
            !isWholeClip(item, project)
    );
    const crowded = taken
        .map((item) => ({
            sec: item.atSec,
            on: taken.filter((other) => other.atSec <= item.atSec && other.toSec > item.atSec),
        }))
        .filter(({ on }) => on.length > MOST_AT_ONCE)
        .sort((a, b) => b.on.length - a.on.length)[0];
    const plays = crowded ? playsAt(project, crowded.sec) : null;
    return crowded && plays !== null
        ? [
              {
                  rule: "too-much",
                  playsSec: plays,
                  sees: `${crowded.on.length} effects at once: ${crowded.on.map((item) => titleOf(item.effect)).join(", ")}`,
                  weight: "taste",
                  advice: `Take one out: ${crowded.on.map((item) => `remove("${item.id}")`).join(" or ")}`,
              },
          ]
        : [];
}

/** Which of the director's own warnings stop a post. The others are worth a look. */
const STOPPING: ReadonlySet<string> = new Set(["do-not-clip", "private-blur", "mail-warning"]);

const ADVICE: Record<string, string> = {
    "cut-warning": 'Move the start or the end with trim(); signals({ signal: "pause" }) and words() show clean places',
    "music-warning":
        "Tell the person who posts it, trim to seconds without it, or allow() it when the song is free to use",
};

/** What the director tells about its own work and no viewer sees as a fault. */
const NO_FAULT: ReadonlySet<string> = new Set(["own-captions"]);

export const musicSentence = (sec: number, project: Evidence["project"]) =>
    `Music plays for ${Math.round(sec)} of the ${Math.round(lengthOf(project))} s. Nobody knows which song; a known one can get the post muted or blocked`;

/** How many seconds of music the finished clip plays: what was cut away with its seconds blocks no post. */
export function musicSec({ facts, project }: Pick<Evidence, "facts" | "project">): number | null {
    const music = facts ? factsOf(facts, "sound").filter(({ label }) => label === "music") : [];
    // Each quarter second of the finished clip: a slowed part counts as long as it plays, and a replay counts again.
    const heard = piecesOf(project)
        .filter(({ piece }) => piece.speed >= STILL_SPEED)
        .reduce((sum, { fromSec, toSec }) => {
            const quarters = Math.round((toSec - fromSec) * 4);
            const hit = Array.from({ length: quarters }, (_, step) =>
                clipSecondAt(project, fromSec + (step + 0.5) / 4)
            ).filter((sec) => music.some((part) => sec >= part.fromSec && sec < part.toSec));
            return sum + hit.length / 4;
        }, 0);
    return facts ? heard : null;
}

/** What the director warns about: a cut inside a word, music that can block the post, "do not clip this". */
export function warnings(evidence: Evidence): Finding[] {
    const { proposals, project } = evidence;
    const music = musicSec(evidence);
    const seesOf = (item: Proposal) =>
        item.effect === "music-warning" && music !== null ? musicSentence(music, project) : item.reason;
    return proposals
        .filter((item) => item.state === "proposed" && item.ops.length === 0 && !NO_FAULT.has(item.effect))
        .filter((item) => item.effect !== "music-warning" || music === null || music >= 1)
        .map((item) => ({
            rule: item.effect,
            playsSec: playsAt(project, item.atSec) ?? 0,
            sees: seesOf(item),
            weight: STOPPING.has(item.effect)
                ? ("stops" as const)
                : item.effect === "cut-warning"
                  ? ("fix" as const)
                  : ("taste" as const),
            ...(item.effect in ADVICE ? { advice: ADVICE[item.effect] } : {}),
        }));
}

/** Words in the picture that nobody has read against the sound. */
export function unreadWords({ clip, lines, texts, proposals }: Evidence): Finding[] {
    const shows =
        texts.length > 0 &&
        proposals.some(
            (item) =>
                item.state === "accepted" && ["acting-captions", "hook-text", "speech-bubble"].includes(item.effect)
        );
    return lines && shows && isHeard(clip.movie)
        ? [
              {
                  rule: "words-unread",
                  playsSec: 0,
                  sees: "The captions show words that a speech model heard, and nobody has checked them",
                  weight: "fix",
                  advice: "Read words() against sound(), and correct a line with words.fix()",
              },
          ]
        : [];
}

const SHORTEST_SEC = 7;
const LONGEST_SEC = 90;

export function length({ project }: Evidence): Finding[] {
    const seconds = lengthOf(project);
    return seconds < SHORTEST_SEC || seconds > LONGEST_SEC
        ? [
              {
                  rule: "length",
                  playsSec: 0,
                  sees: `The clip is ${Math.round(seconds)} s long; most good ones have 15 to 60 s`,
                  weight: "taste",
                  advice: "Change it with trim() or cut()",
              },
          ]
        : [];
}
