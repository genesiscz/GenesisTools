import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelSize } from "@genesiscz/utils/ai/local/artifacts/model-files";
import { installedMicLauncher, PcmCaptureError } from "@genesiscz/utils/ai/stt/capture/pcm-source";
import { recordPcmClip } from "@genesiscz/utils/ai/voice/record";
import { playBuffer } from "@genesiscz/utils/audio/playback";
import { wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { agentHere } from "@genesiscz/utils/cli/person";
import { formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { capsuleLevelFromRms } from "@genesiscz/utils/macos/voice-capsule";
import * as p from "@genesiscz/utils/prompts/p";
import { type EnterOrLeave, enterOrLeave } from "@genesiscz/utils/terminal/keys";
import { personConsent } from "./consent";
import { voiceLearner } from "./learners";
import {
    type LearnedWays,
    type LearnerOf,
    learnEachWay,
    learnerOfWay,
    loadsTogether,
    mayLearn,
    mayUseWay,
    ownVoiceState,
} from "./own-voice";
import { AT_MOST_SEC, LANGUAGE_NAMES, LONG_ENOUGH_SEC, READ_THIS } from "./reading";
import { prepareRecording, RECORDING_RATE } from "./recording";
import { getRecording, type RecordingSource, type RecordingText, recordingSound } from "./recordings";
import { OWN_VOICE_LANGUAGES, OWN_VOICE_WAYS, type OwnVoiceLanguage, type OwnVoiceWay } from "./schemas";
import { allowSend, keptRecordingOf, recordingSend } from "./sends";
import type { LearnedVoice, VoiceLearner } from "./types";

/** `voice learn` at the terminal: it records the person when no recording is given, and asks for what is missing. */

/** What the person typed after the command. A flag without a value is asked, as one that is not there. */
export interface LearnFlags {
    name?: string;
    language?: string | boolean;
    way?: string | boolean;
    writtenConsent?: boolean;
}

const BARS = 14;
/** Below this a microphone gives only its own noise. */
const HEARD_LEVEL = 0.15;

/** What the terminal uses of this Mac. A test has its own, so nothing records and nothing plays there. */
export interface VoiceTerminal {
    record: typeof recordPcmClip;
    key(input: { signal?: AbortSignal }): Promise<EnterOrLeave>;
    play(file: string): Promise<void>;
    show(text: string): void;
}

const LIVE_TERMINAL: VoiceTerminal = {
    record: (ask) => recordPcmClip({ ...ask, micLauncher: installedMicLauncher() }),
    key: enterOrLeave,
    play: (file) => playBuffer(readFileSync(file), "audio/wav", { wait: true }),
    show: (text) => out.printErr(text),
};

function liveLine({ sec, level, heard }: { sec: number; level: number; heard: boolean }): string {
    const lit = Math.round(level * BARS);
    const meter = `${"▮".repeat(lit)}${"▯".repeat(BARS - lit)}`;
    const quiet = sec > 2 && !heard;
    const says = quiet
        ? "No sound yet. Choose the microphone in System Settings, Sound, Input."
        : sec < LONG_ENOUGH_SEC
          ? "Read on. Enter ends it."
          : "Long enough. Enter ends it.";
    return `●  ${formatTimecode(sec, { hours: "auto" })}  ${meter}  ${says}`;
}

/** One take, as a WAV file that only its owner can read. Null: he left. */
async function takeOne({
    folder,
    signal,
    terminal,
}: {
    folder: string;
    signal?: AbortSignal;
    terminal: VoiceTerminal;
}) {
    const [stop, left, over] = [new AbortController(), new AbortController(), new AbortController()];
    const pressed = terminal.key({ signal: over.signal }).then((key) => {
        if (key) {
            (key === "enter" ? stop : left).abort();
        }
    });
    const pcm = join(mkdtempSync(join(folder, "take-")), "take.pcm");
    let heard = false;

    try {
        await terminal.record({
            output: pcm,
            sampleRateHz: RECORDING_RATE,
            maxDurationMs: AT_MOST_SEC * 1000,
            signal: signal ? AbortSignal.any([signal, left.signal]) : left.signal,
            stopSignal: stop.signal,
            onEvent: (event) => {
                if (event.kind === "level") {
                    const level = capsuleLevelFromRms(event.rms);
                    heard ||= level > HEARD_LEVEL;
                    terminal.show(`\r\x1b[2K${liveLine({ sec: event.durationMs / 1000, level, heard })}`);
                }
            },
        });
    } catch (error) {
        signal?.throwIfAborted();

        if (left.signal.aborted) {
            return null;
        }

        if (error instanceof PcmCaptureError && error.code === "microphone_permission") {
            throw new Error(
                "GenesisTools may not use the microphone. Allow it in System Settings, Privacy & Security, Microphone.",
                { cause: error }
            );
        }

        throw error;
    } finally {
        over.abort();
        await pressed;
        terminal.show("\r\x1b[2K");
    }

    const wav = pcm.replace(/pcm$/, "wav");
    writeFileSync(wav, wavOfPcm16(readFileSync(pcm), RECORDING_RATE), { mode: 0o600 });
    return wav;
}

/** Records until he is content with a take. Null: he left. */
export async function recordAtTerminal({
    folder,
    language,
    hint,
    signal,
    terminal = LIVE_TERMINAL,
}: {
    folder: string;
    language: OwnVoiceLanguage;
    hint: string;
    signal?: AbortSignal;
    terminal?: VoiceTerminal;
}): Promise<string | null> {
    p.note(READ_THIS[language].join("\n"), "Read this, or say what you like");
    p.log.info(`${hint} It ends by itself after ${AT_MOST_SEC} seconds.`);

    while (true) {
        p.log.step("Press Enter to record, or Escape to leave.");

        if ((await terminal.key({ signal })) !== "enter") {
            signal?.throwIfAborted();
            return null;
        }

        const take = await takeOne({ folder, signal, terminal });

        if (!take) {
            return null;
        }

        // The same look that the learning takes, so a take that it would refuse is said here.
        const heard = await prepareRecording({ path: take, into: folder, signal }).catch((error: unknown) => {
            signal?.throwIfAborted();
            return error instanceof Error ? error.message : String(error);
        });

        if (typeof heard === "string") {
            p.log.warn(heard);
            continue;
        }

        const next = async () =>
            p.select({
                message: `Recorded ${formatTimecode(heard.seconds, { hours: "auto" })} of speech.`,
                options: [
                    { value: "use", label: "Use it" },
                    { value: "listen", label: "Listen to it" },
                    { value: "again", label: "Record again" },
                ],
                cancel: "back",
            });
        let choice = await next();

        while (choice === "listen") {
            await terminal.play(take);
            choice = await next();
        }

        if (choice === "use") {
            return take;
        }

        if (p.isCancel(choice)) {
            return null;
        }
    }
}

/** The values of a flag, or null when it has to be asked. */
function given<T extends string>(flag: string, value: string | boolean | undefined, known: readonly T[]): T[] | null {
    if (typeof value !== "string") {
        return null;
    }

    const asked = value.split(",").map((part) => part.trim());
    const found = known.filter((one) => asked.includes(one));

    if (found.length === 0 || asked.some((part) => !known.some((one) => one === part))) {
        throw new Error(`${flag} is ${known.join(", ")}`);
    }

    return found;
}

/** The question before a voice is learned: whose it is, what has to be loaded first and who gets the recording, in one. */
function learnQuestion(written: boolean, bytes: number, { sendsTo, title }: VoiceLearner): string {
    const whose = written
        ? "Do you have the written consent of this person?"
        : `Is this your own voice, and may ${sendsTo ? title : "a program"} learn it?`;
    const loads = bytes > 0 ? [`It loads ${modelSize(bytes)} first.`] : [];
    const sends = sendsTo
        ? [`The recording is sent to ${sendsTo}, and the voice stays there until you forget it.`]
        : [];
    return [whose, ...loads, ...sends].join(" ");
}

/** Each new line once: a load says every tenth part of it. */
export function newLines(say: (line: string) => void): (share: number | null, words: string) => void {
    let last = "";
    return (share, words) => {
        const line = share === null ? words : `${words}, ${Math.floor(share * 10) * 10} %`;

        if (line !== last) {
            last = line;
            say(line);
        }
    };
}

export interface LearnWays {
    recording: string;
    name: string;
    language: OwnVoiceLanguage;
    ways: readonly OwnVoiceWay[];
    /** All the ways that he chose, for the names. Absent: `ways`. */
    among?: readonly OwnVoiceWay[];
    writtenConsent?: boolean;
    ask(question: string): Promise<boolean>;
    agent?: string | null;
    learnerOf?: LearnerOf;
    signal?: AbortSignal;
    say?(line: string): void;
    /** The library id, when the recording is one. */
    from?: string;
    source?: RecordingSource;
    text?: RecordingText;
}

/**
 * Asks once for each place that gets the recording, and then learns every way. Who is at the terminal comes from the
 * process (`agentHere`), and the command passes nothing else: only a test gives its own answer and its own caller.
 */
export async function learnInTerminal({
    recording,
    name,
    language,
    ways,
    among = ways,
    writtenConsent = false,
    ask,
    agent = agentHere(),
    learnerOf = voiceLearner,
    signal,
    say = (line: string) => out.log.info(line),
    from,
    source,
    text,
}: LearnWays): Promise<LearnedWays> {
    const kind = writtenConsent ? "written-consent" : "own-voice";
    const [voices, failed]: [LearnedWays["voices"], LearnedWays["failed"]] = [[], []];
    // Refused before the question, so an agent never reads it as something to answer.
    const wanted = await Promise.all(
        ways.map(async (way) => {
            const learner = learnerOfWay(way, learnerOf);
            const loadsBytes = await mayLearn({ recording, way, loadsBytes: Number.POSITIVE_INFINITY, learner });
            personConsent({ kind, sendsTo: learner.sendsTo, agent });
            return { way, learner, loadsBytes };
        })
    );

    for (const [sendsTo, group] of Map.groupBy(wanted, ({ learner }) => learner.sendsTo)) {
        const bytes = await loadsTogether(group);
        const [{ learner }] = group;
        const kept = sendsTo ? await keptRecordingOf({ recording, from }) : undefined;
        const { question } = await recordingSend(kept, learner);

        if (!(await ask(learnQuestion(writtenConsent, bytes, learner)))) {
            continue;
        }

        if (question && !(await ask(`${question.text} ${question.title}`))) {
            continue;
        }

        const consent = personConsent({ kind, sendsTo, agent });

        if (question) {
            allowSend(question, consent);
        }

        const learned = await learnEachWay({
            recording,
            name,
            language,
            wanted: group,
            among,
            consent,
            signal,
            progress: newLines(say),
            from,
            source,
            text,
        });
        voices.push(...learned.voices);
        failed.push(...learned.failed);
    }

    return { voices, failed };
}

/** The name, the language and the ways that no flag gave. Null: he left. */
async function askMissing({
    flags,
    learnerOf,
}: {
    flags: { name: string; language: OwnVoiceLanguage | null; ways: OwnVoiceWay[] | null };
    learnerOf: LearnerOf;
}): Promise<{ name: string; language: OwnVoiceLanguage; ways: OwnVoiceWay[] } | null> {
    const name =
        flags.name ||
        (await p.text({
            message: "What is the voice called?",
            validate: (value) => (value.trim() ? undefined : "Give the voice a name."),
            cancel: "back",
        }));

    if (p.isCancel(name)) {
        return null;
    }

    const language =
        flags.language ??
        (await p.select({
            message: "Which language is spoken in the recording?",
            options: OWN_VOICE_LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] })),
            cancel: "back",
        }));

    if (p.isCancel(language)) {
        return null;
    }

    if (flags.ways) {
        return { name: name.trim(), language, ways: flags.ways };
    }

    const offered = (await ownVoiceState(learnerOf)).ways.filter(({ why }) => why === null);
    const here = offered.filter(({ missing, sendsTo }) => !missing && !sendsTo).map(({ id }) => id);
    const ways = await p.multiselect({
        message: "How is it learned? Each way makes a voice of its own.",
        options: offered.map(({ id, title, learner, missing, sendsTo }) => ({
            value: id,
            label: title,
            hint: sendsTo
                ? `sent to ${sendsTo}`
                : `${learner} on this Mac, ${missing ? `loads ${missing.size}` : "ready"}`,
        })),
        initialValues: here.length > 0 ? here : offered.slice(0, 1).map(({ id }) => id),
        required: true,
        cancel: "back",
    });
    return p.isCancel(ways) ? null : { name: name.trim(), language, ways };
}

/** The whole command. The recording that is made here is in a private folder that goes with the end of it. */
export async function learnWithQuestions({
    recording,
    from,
    flags,
    signal,
    agent = agentHere(),
    learnerOf = voiceLearner,
    terminal,
    say,
}: {
    recording?: string;
    /** A recording of the library, by its id: nothing is recorded, and no file is asked. */
    from?: string;
    flags: LearnFlags;
    signal?: AbortSignal;
    agent?: string | null;
    learnerOf?: LearnerOf;
    terminal?: VoiceTerminal;
    say?(line: string): void;
}): Promise<LearnedVoice[]> {
    if (from && recording) {
        throw new Error("Give a file or --from, not both");
    }

    const kept = from ? getRecording(from) : null;
    const languages =
        given("--language", flags.language, OWN_VOICE_LANGUAGES) ??
        OWN_VOICE_LANGUAGES.filter((code) => code === kept?.language);
    const ways = given("--way", flags.way, OWN_VOICE_WAYS);

    if (flags.name !== undefined && !flags.name.trim()) {
        throw new Error("--name is empty. Give the voice a name.");
    }

    if (languages.length > 1) {
        throw new Error("--language takes one language: the one that is spoken in the recording");
    }

    // Nobody records himself for a way that cannot learn here.
    personConsent({ kind: flags.writtenConsent ? "written-consent" : "own-voice", agent });
    const state = await ownVoiceState(learnerOf);

    for (const way of ways ?? []) {
        await mayUseWay({ way, learner: learnerOfWay(way, learnerOf) });
    }

    if (!ways && state.ways.every(({ why }) => why !== null)) {
        throw new Error(state.ways[0]?.why ?? "No way to learn a voice is ready on this Mac.");
    }

    const folder = mkdtempSync(join(tmpdir(), "gt-voice-"));

    try {
        const hint = state.ways[0]?.hint ?? "";
        const language = languages[0] ?? null;
        const file =
            (kept ? recordingSound(kept) : recording) ??
            (await recordAtTerminal({ folder, language: language ?? "cs", hint, signal, terminal }));
        const asked = file
            ? await askMissing({
                  flags: { name: flags.name?.trim() ?? "", language, ways },
                  learnerOf,
              })
            : null;
        const source: RecordingSource | undefined = kept || recording ? undefined : { kind: "microphone" };

        if (!file || !asked) {
            p.log.info("Nothing was learned.");
            return [];
        }

        const voices: LearnedVoice[] = [];
        let open: readonly OwnVoiceWay[] = asked.ways;

        while (open.length > 0) {
            const { voices: made, failed } = await learnInTerminal({
                recording: file,
                name: asked.name,
                language: asked.language,
                ways: open,
                among: asked.ways,
                writtenConsent: flags.writtenConsent,
                ask: async (message) => (await p.confirm({ message, initialValue: false, cancel: "back" })) === true,
                agent,
                learnerOf,
                signal,
                say,
                from,
                source,
            });
            voices.push(...made);

            for (const { why } of failed) {
                p.log.error(why);
            }

            const isAgain =
                failed.length > 0 &&
                (await p.confirm({ message: "Try again with the same recording?", cancel: "back" })) === true;
            process.exitCode = failed.length > 0 && !isAgain ? 1 : process.exitCode;
            open = isAgain ? failed.map(({ way }) => way) : [];
        }

        if (voices.length === 0) {
            p.log.info("Nothing was learned.");
        }

        return voices;
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}
