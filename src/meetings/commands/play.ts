import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger, out } from "@genesiscz/utils/logger";
import {
    LISTEN_PLAYERS,
    MEETING_PLAYERS,
    type MeetingsConfig,
    MeetingsConfigStore,
    TONE_PRESET_NAMES,
    type ToneSoundSetting,
    toneSoundSettingSchema,
} from "@genesiscz/utils/meetings/config";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { formatClock, parseClock } from "@genesiscz/utils/transcribe/render";
import type { Command } from "commander";
import { clockMove, movedValue } from "../lib/join-clock";
import { joinedInto } from "../lib/join-recordings";
import { MOMENT_ERROR_CODES, type Moment, MomentError, type MomentTarget, momentTargetSchema } from "../lib/moment";
import { PLAYERS, pickPlayer } from "../lib/players";
import { persistClip } from "../lib/saved-clip";
import type { MeetingsParams } from "../lib/service/api";
import { withMeetingsClient } from "../lib/service/client";
import { MeetingsServiceError } from "../lib/service/handlers";
import { errorText, fail, TOOL, unknownMeetingText } from "../lib/shared";
import { TRACK_KINDS, type TrackKind } from "../lib/sound";
import { playMeetingSound, trackClip } from "../lib/sound-playback";
import { playInWindow, type WindowPlayRoute } from "../lib/window";

const { log } = logger.scoped("meetings-play");

interface PlayOptions {
    track?: string | boolean;
    at?: string;
    to?: string;
    item?: string;
    target?: string;
    clip?: boolean;
    save?: boolean;
    title?: string;
    quote?: string;
    moment?: boolean;
    window?: boolean;
    before?: string;
    padBefore?: string;
    padAfter?: string;
    length?: string;
    screen?: boolean;
    tone?: string | false;
    player?: string;
    json?: boolean;
    start?: boolean;
}

/** A count of seconds as typed: a non-negative number, else undefined. */
function seconds(value: string): number | undefined {
    const parsed = Number(value);
    return value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * What the flags ask to play: a Moment target (`--item`, `--target`, `--at` with `--to` or `--clip`), the open-ended
 * play of `--at` alone (today's `play`), or why the flags do not name one.
 */
function wanted(opts: PlayOptions): { target: MomentTarget } | { atSec: number } | { error: string } {
    const named = [opts.at, opts.item, opts.target].filter((flag) => flag !== undefined).length;

    if (named !== 1) {
        return {
            error:
                named === 0
                    ? "Name what to play: --at <time>, --item <id> or --target <json>."
                    : "--at, --item and --target each name what to play; give one of them.",
        };
    }

    if (opts.to !== undefined && opts.at === undefined) {
        return { error: "--to ends the range that --at starts." };
    }

    if (opts.item !== undefined) {
        return { target: { kind: "item", id: opts.item } };
    }

    if (opts.target !== undefined) {
        let value: unknown;

        try {
            value = SafeJSON.parse(opts.target, { strict: true });
        } catch {
            return { error: `--target is not JSON: ${opts.target}` };
        }

        const parsed = momentTargetSchema.safeParse(value);
        return parsed.success
            ? { target: parsed.data }
            : {
                  error: `--target is not a Moment target (${parsed.error.issues[0]?.message}). Try {"kind":"range","fromSec":60,"toSec":75}.`,
              };
    }

    const atSec = parseClock(opts.at ?? "");

    if (atSec === undefined) {
        return { error: "--at needs a transcript time: 1:23:50, 23:50 or seconds." };
    }

    if (opts.to === undefined) {
        return opts.clip || opts.save || opts.moment ? { target: { kind: "time", atSec } } : { atSec };
    }

    const toSec = parseClock(opts.to);
    return toSec === undefined
        ? { error: "--to needs a transcript time: 1:23:50, 23:50 or seconds." }
        : { target: { kind: "range", fromSec: atSec, toSec } };
}

/**
 * `--tone`: a preset's name, a sound file's path, or a tone setting as JSON (`{"file":"/x.wav","volume":0.3}`,
 * `{"hz":440,"sec":0.2}`). A preset plays at its own volume, a file at the default one.
 */
function toneFlag(value: string): { sound: ToneSoundSetting } | { error: string } {
    const preset = TONE_PRESET_NAMES.find((name) => name === value);

    if (preset) {
        return { sound: toneSoundSettingSchema.parse({ preset }) };
    }

    if (value.trim().startsWith("{")) {
        let json: unknown;

        try {
            json = SafeJSON.parse(value, { strict: true });
        } catch {
            return { error: `--tone is not JSON: ${value}` };
        }

        const parsed = toneSoundSettingSchema.safeParse(json);
        return parsed.success
            ? { sound: parsed.data }
            : { error: `--tone is not a tone (${parsed.error.issues[0]?.message}). Try {"hz":440,"sec":0.2}.` };
    }

    return existsSync(value)
        ? { sound: toneSoundSettingSchema.parse({ file: resolve(value) }) }
        : { error: `--tone takes a preset (${TONE_PRESET_NAMES.join(", ")}), a sound file or JSON; ${value} is none.` };
}

/** One line for a person: what the Moment hears, the clip around it, where the tone sounds, and the screen. */
function momentLine(moment: Moment): string {
    const tone = moment.tone ? `, tone at ${formatClock(moment.tone.atSec)}` : "";
    const screen = moment.screen?.length ? `; screen: ${moment.screen.map((frame) => frame.file).join(", ")}` : "";
    const heard = `${formatClock(moment.fromSec)}–${formatClock(moment.toSec)}`;
    // A range is named by its span already: print it once.
    const named = moment.label === heard ? heard : `${moment.label} ${heard}`;
    return `${named} (clip ${formatClock(moment.startSec)}–${formatClock(moment.endSec)}${tone})${screen}`;
}

/** A Moment target: planned (`--no-start`), cut (`--clip`), or cut and played once in the clip player. */
async function playMoment(record: MeetingRecord, target: MomentTarget, opts: PlayOptions): Promise<void> {
    if (opts.before !== undefined) {
        fail(
            "--before sets the lead-in of an open-ended --at play; a Moment pads by playback.listen.padBeforeSec and padAfterSec."
        );
        return;
    }

    const tone = typeof opts.tone === "string" ? toneFlag(opts.tone) : undefined;

    if (tone && "error" in tone) {
        fail(tone.error);
        return;
    }

    const toneSound = tone?.sound;
    const overrides: { padSec?: number; padAfterSec?: number; lengthSec?: number; screen?: false } = {};
    for (const [flag, value, key] of [
        ["--pad-before", opts.padBefore, "padSec"],
        ["--pad-after", opts.padAfter, "padAfterSec"],
        ["--length", opts.length, "lengthSec"],
    ] as const) {
        if (value === undefined) {
            continue;
        }

        const parsed = seconds(value);
        if (parsed === undefined || (key === "lengthSec" && parsed === 0)) {
            fail(`${flag} needs ${key === "lengthSec" ? "a positive" : "a non-negative"} number of seconds.`);
            return;
        }

        overrides[key] = parsed;
    }

    if (opts.screen === false) {
        overrides.screen = false;
    }

    if (opts.save) {
        const saved = await withMeetingsClient((client) =>
            client.call("moment.save", {
                meeting: record.id,
                target,
                ...overrides,
                ...(toneSound ? { toneSound, tone: true } : {}),
                ...(opts.tone === false ? { tone: false } : {}),
                ...(opts.title ? { title: opts.title } : {}),
                ...(opts.quote ? { quote: opts.quote } : {}),
            })
        );
        opts.json
            ? out.result(SafeJSON.stringify(saved, null, 2))
            : ui.ok(`Saved ${saved.entry.title}: ${saved.clip.path}`);
        return;
    }

    if (opts.start === false) {
        const planned = await withMeetingsClient((client) =>
            client.call("moment.plan", {
                meeting: record.id,
                target,
                ...(toneSound ? { toneSound } : {}),
                ...(opts.tone === false ? { tone: false } : {}),
                ...overrides,
            })
        );

        // A Moment that cannot play here (no sound, no ffmpeg, still recording) is refused with its code as the lead,
        // as a cut is: the request window dims its Play button, and the Meetings window reads the reason.
        if (!planned.moment || planned.cannot) {
            fail(`[${planned.cannot?.code}] ${planned.cannot?.message}`);
            return;
        }

        opts.json ? out.result(SafeJSON.stringify(planned.moment, null, 2)) : out.println(momentLine(planned.moment));
        return;
    }

    const playback = opts.clip ? undefined : (await new MeetingsConfigStore().read()).global.playback;

    if (playback && opts.window && opts.player === undefined) {
        const params: MeetingsParams<"moment.clip"> = {
            meeting: record.id,
            target,
            ...(toneSound ? { toneSound } : {}),
            ...(opts.tone === false ? { tone: false } : {}),
            ...overrides,
        };
        const route = await routeToWindow(params, playback.window);

        if (route) {
            opts.json
                ? out.result(SafeJSON.stringify({ window: true, route, ...params }, null, 2))
                : ui.ok(
                      route === "opened"
                          ? "Opened the Meetings window to play the Moment."
                          : "Sent the Moment to the Meetings window."
                  );
            return;
        }
    }

    let player: (typeof LISTEN_PLAYERS)[number] | undefined;

    if (playback) {
        const requested = opts.player === undefined ? undefined : LISTEN_PLAYERS.find((id) => id === opts.player);

        if (opts.player !== undefined && !requested) {
            fail(`--player ${opts.player} does not play a clip: ${LISTEN_PLAYERS.join(", ")}`);
            return;
        }

        const listen = playback.listen;
        player = requested
            ? PLAYERS[requested].available()
                ? requested
                : undefined
            : pickPlayer(listen.player, LISTEN_PLAYERS)?.id;

        if (!player) {
            fail(
                requested ? `${requested} is not installed on this Mac.` : "No clip player found (afplay, VLC, ffplay)."
            );
            return;
        }
    }

    const cut = await withMeetingsClient((client) =>
        client.call("moment.clip", {
            meeting: record.id,
            target,
            ...(toneSound ? { toneSound } : {}),
            ...(opts.tone === false ? { tone: false } : {}),
            ...overrides,
        })
    );

    if (cut.tone?.sound.fallback && !opts.json) {
        ui.warn(cut.tone.sound.fallback);
    }
    if (!player) {
        opts.json ? out.result(SafeJSON.stringify(cut, null, 2)) : ui.ok(`Cut ${momentLine(cut)}: ${cut.path}`);
        return;
    }

    const argv = PLAYERS[player].clipArgv(cut.path);
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    child.unref();
    log.debug({ argv, pid: child.pid }, "clip player started");
    opts.json
        ? out.result(SafeJSON.stringify({ ...cut, player, pid: child.pid }, null, 2))
        : ui.ok(`Playing ${momentLine(cut)} in ${player}.`);
}

/**
 * The Moment in the Meetings window as `playback.window` says, or undefined for the command player: `mode: "running"`
 * while no window runs, or a window that could not open (an app without the Meetings part), which says so first.
 */
async function routeToWindow(
    params: MeetingsParams<"moment.clip">,
    window: MeetingsConfig["global"]["playback"]["window"]
): Promise<WindowPlayRoute | undefined> {
    try {
        return await playInWindow(params, window);
    } catch (err) {
        ui.warn(`The Meetings window did not open (${errorText(err)}); the command player plays the Moment.`);
        return undefined;
    }
}

async function play(ref: string, opts: PlayOptions): Promise<void> {
    if (opts.save && (opts.clip || opts.start === false || opts.window || opts.player !== undefined)) {
        fail("--save keeps a clip without playing it; omit --clip, --no-start, --window and --player.");
        return;
    }
    if (!opts.save && (opts.title !== undefined || opts.quote !== undefined)) {
        fail("--title and --quote describe a saved clip; add --save.");
        return;
    }
    let what = wanted(opts);

    if ("error" in what) {
        fail(what.error);
        return;
    }

    let track: TrackKind | undefined;
    if (opts.track !== undefined) {
        track = TRACK_KINDS.find((kind) => kind === opts.track);
        if (!track) {
            fail(`--track needs ${TRACK_KINDS.join(", ")}. Try: ${TOOL} play ${ref} --at 10 --track source-mic`);
            return;
        }
        if ("target" in what && what.target.kind !== "range") {
            fail("--track takes a time or an --at/--to range. Use both --at and --to for --clip or --save.");
            return;
        }
        if (
            opts.tone !== undefined ||
            opts.window ||
            opts.padBefore !== undefined ||
            opts.padAfter !== undefined ||
            opts.length !== undefined ||
            opts.screen === false
        ) {
            fail(
                "--track uses the original track. Omit --tone, --window, --pad-before, --pad-after, --length and --no-screen."
            );
            return;
        }
    }

    if (opts.tone !== undefined && !("target" in what)) {
        fail("--tone sets a Moment's tone; --at alone plays on from there without one (add --moment, --to or --clip).");
        return;
    }

    if (
        !("target" in what) &&
        (opts.padBefore !== undefined ||
            opts.padAfter !== undefined ||
            opts.length !== undefined ||
            opts.screen === false)
    ) {
        fail("--pad-before, --pad-after, --length and --no-screen require a Moment (add --moment, --to or --clip).");
        return;
    }

    const beforeSec = opts.before === undefined ? undefined : seconds(opts.before);

    if (opts.before !== undefined && beforeSec === undefined) {
        fail(`--before ${opts.before} is not a number of seconds (try 5).`);
        return;
    }

    try {
        const store = new MeetingStore();
        let record = store.resolve(ref);

        // A link or a note saved before a join names the later recording's old id and its own seconds.
        if (!record) {
            const joined = joinedInto(store, ref);

            if (joined) {
                ui.dim(
                    `${ref} is part of ${joined.record.id} now; its times start at ${formatClock(joined.part.offsetMs / 1000)} there.`
                );
                record = joined.record;
                what = movedValue(what, clockMove(joined.part.offsetMs));
            }
        }

        if (!record) {
            fail(unknownMeetingText(store, ref));
            return;
        }

        if ("target" in what && !track) {
            await playMoment(record, what.target, opts);
            return;
        }

        // Only a range reaches here as a target: a track plays it (a Moment took every other target above).
        const range = "target" in what && what.target.kind === "range" ? what.target : undefined;
        if (range && track && (opts.clip || opts.save)) {
            if (beforeSec !== undefined || opts.player !== undefined) {
                fail("A track clip needs an exact --at and --to range. Omit --before and --player.");
                return;
            }
            const result = await trackClip({
                store,
                record,
                track,
                fromSec: range.fromSec,
                toSec: range.toSec,
                planOnly: opts.start === false,
            });
            if (!result.cut) {
                opts.json ? out.result(SafeJSON.stringify(result, null, 2)) : out.println(result.plannedCut.audioPath);
            } else if (opts.save) {
                const saved = await persistClip({ store, record, clip: result, title: opts.title, quote: opts.quote });
                opts.json
                    ? out.result(SafeJSON.stringify(saved, null, 2))
                    : ui.ok(`Saved ${saved.entry.title}: ${saved.clip.path}`);
            } else {
                opts.json ? out.result(SafeJSON.stringify(result, null, 2)) : out.println(result.path);
            }

            if (result.cut && result.quiet && !opts.json) {
                ui.warn(result.quiet);
            }
            return;
        }
        const played = await playMeetingSound({
            store,
            record,
            atSec: "atSec" in what ? what.atSec : (range?.fromSec ?? 0),
            ...(range ? { toSec: range.toSec } : {}),
            ...(beforeSec === undefined ? {} : { beforeSec }),
            ...(track ? { track } : {}),
            ...(opts.player === undefined ? {} : { player: opts.player }),
            start: opts.start !== false,
        });
        const later = played.parts.length > 1 ? ` and ${played.parts.length - 1} later pieces` : "";

        if (opts.json) {
            out.result(SafeJSON.stringify(played, null, 2));
            return;
        }

        ui.ok(
            played.pid === undefined
                ? `Would play ${record.id} from ${formatClock(played.fromSec)} on ${played.track} in ${played.player}: ${played.argv.join(" ")}`
                : `Playing ${record.id} from ${formatClock(played.fromSec)} on ${played.track} in ${played.player}: ${basename(played.audioPath)}${later}.`
        );

        if (played.quiet) {
            ui.warn(played.quiet);
        }
    } catch (err) {
        fail(new Error(momentFailure(err), { cause: err }));
    }
}

/**
 * A failed play in words: a target the meeting does not have leads with its code, as a conflict does
 * (`[unknown-item] …`); a state of this Mac (no audio, no ffmpeg) is its sentence alone, as before the service.
 */
function momentFailure(err: unknown): string {
    if (err instanceof MeetingsServiceError && err.code === "unplayable") {
        const reason = typeof err.data === "object" && err.data !== null ? Reflect.get(err.data, "reason") : undefined;
        const coded = MOMENT_ERROR_CODES.find((code) => code === reason);
        return coded ? `[${coded}] ${err.message}` : err.message;
    }

    return err instanceof MomentError ? `[${err.code}] ${err.message}` : errorText(err);
}

export function registerPlayCommand(program: Command): void {
    program
        .command("play")
        .argument("<meeting>", "meeting id, a unique prefix, last, or wisprflow:<id>")
        .argument("[time]", "transcript time, equivalent to --at")
        .description(
            "Play the meeting's audio from a transcript time, or the Moment of an item, a time or a range: a bounded clip with the tone before the asked spot"
        )
        .option("--at <time>", "transcript time: 1:23:50, 23:50 or seconds; alone it plays on from there")
        .option(
            "--track [kind]",
            `audio track: ${TRACK_KINDS.join(", ")}; absent uses the best track of the line's seat`
        )
        .option("--to <time>", "with --at: the Moment of the range from --at to this time")
        .option("--item <id>", "the Moment of an item: its id (i42) or a question's number (Q12, 12)")
        .option(
            "--target <json>",
            'any Moment target as JSON: {"kind":"selection","from":{"atSec":60,"fraction":0.5},"to":{"atSec":70}}, {"kind":"stretch","atSec":60}'
        )
        .option("--clip", "cut a Moment or a --track range to a WAV and print it without playback")
        .option(
            "--save",
            "save the clip under the meeting and list it in Context; no playback, tone or padding by default"
        )
        .option("--title <text>", "title for --save in the meeting's Context")
        .option("--quote <text>", "selected words to keep beside --save in Context")
        .option(
            "--moment",
            "with --at alone: play the Moment at that time (a bounded clip with the tone), not on from there"
        )
        .option(
            "--window",
            "play a Moment in the Meetings window: a running one, or one opened on the meeting (playback.window.mode open, the default; running keeps the command player while no window runs). It comes to the front without the keyboard (playback.window.focus keep; take activates it)"
        )
        .option("--before <sec>", "start this many seconds earlier (default: playback.beforeSec, 5); --at alone only")
        .option(
            "--tone <sound>",
            `a Moment's tone for this call: a preset (${TONE_PRESET_NAMES.join(", ")}), a sound file, or JSON ({"hz":440,"sec":0.2}); default playback.listen.tone.sound. It sounds even when playback.listen.tone.enabled is off`
        )
        .option("--no-tone", "suppress the tone for this Moment without changing the saved setting")
        .option("--pad-before <sec>", "this Moment's leading pad in seconds")
        .option("--pad-after <sec>", "this Moment's trailing pad in seconds")
        .option("--length <sec>", "limit this Moment's requested span to this many seconds, before padding")
        .option("--no-screen", "skip screen frames for this Moment")
        .option(
            "--player <id>",
            `this player for one call: ${MEETING_PLAYERS.join(", ")} for --at alone, ${LISTEN_PLAYERS.join(", ")} for a Moment`
        )
        .option(
            "--json",
            "print the track, path, channel and file seconds, plus the opened audioPath/startSec, cut, player, argv and pid when started; for a Moment the Moment with path, player and pid when made"
        )
        .option(
            "--no-start",
            "plan without playback or cutting, including with --clip. JSON puts a future WAV under plannedCut"
        )
        .action((meeting: string, time: string | undefined, opts: PlayOptions) => {
            if (time !== undefined && opts.at !== undefined) {
                fail("Give the positional time or --at, not both.");
                return;
            }
            return play(meeting, { ...opts, ...(time === undefined ? {} : { at: time }) });
        });
}
