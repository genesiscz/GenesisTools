import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PcmCaptureError } from "@genesiscz/utils/ai/stt/capture/pcm-source";
import { recordPcmClip } from "@genesiscz/utils/ai/voice/record";
import { personConsent } from "@genesiscz/utils/ai/voices/consent";
import { voiceLearner } from "@genesiscz/utils/ai/voices/learners";
import { prepareRecording, RECORDING_RATE } from "@genesiscz/utils/ai/voices/recording";
import type { LearnedVoice, VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { playBuffer } from "@genesiscz/utils/audio/playback";
import { wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { agentHere } from "@genesiscz/utils/cli/person";
import { formatBytes, formatTimecode } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { installedGenesisAppLauncher } from "@genesiscz/utils/macos/genesis-app";
import { capsuleLevelFromRms } from "@genesiscz/utils/macos/voice-capsule";
import * as p from "@genesiscz/utils/prompts/p";
import { type EnterOrLeave, enterOrLeave } from "@genesiscz/utils/terminal/keys";
import {
    type LearnerOf,
    learnerOfWay,
    learnOwnVoice,
    mayLearn,
    mayUseWay,
    OWN_VOICE_LANGUAGES,
    OWN_VOICE_WAYS,
    type OwnVoiceWay,
    ownVoiceState,
    voiceNameOf,
} from "../lib/studio/own-voice";

/** `voice learn` at the terminal: it records the person when no recording is given, and asks for what is missing. */

type Language = (typeof OWN_VOICE_LANGUAGES)[number];

/** What the person typed after the command. A flag without a value is asked, as one that is not there. */
export interface LearnFlags {
    name?: string;
    language?: string | boolean;
    way?: string | boolean;
    writtenConsent?: boolean;
}

const LANGUAGE_NAMES: Readonly<Record<Language, string>> = { cs: "Czech", sk: "Slovak", en: "English" };

/** About half a minute of speech, for a person who does not know what to say. */
const READ_THIS: Readonly<Record<Language, readonly string[]>> = {
    cs: [
        "Dneska se podíváme na jednu věc, která zní úplně špatně, ale je to pravda.",
        "Mrak, který vidíš nad hlavou, váží zhruba pět set tun.",
        "To je asi jako sto slonů. A přesto nespadne. Jak je to možné?",
        "Kapky jsou tak malé, že je vzduch skoro unese.",
        "Padají pomaleji, než ty jdeš po schodech.",
        "Napiš mi do komentářů, jestli bys to uhodl.",
    ],
    sk: [
        "Dnes sa pozrieme na jednu vec, ktorá znie úplne zle, ale je to pravda.",
        "Mrak, ktorý vidíš nad hlavou, váži zhruba päťsto ton.",
        "To je asi ako sto slonov. A predsa nespadne. Ako je to možné?",
        "Kvapky sú také malé, že ich vzduch takmer unesie.",
        "Padajú pomalšie, než ty ideš po schodoch.",
        "Napíš mi do komentárov, či by si to uhádol.",
    ],
    en: [
        "Today we look at one thing that sounds completely wrong, and still it is true.",
        "The cloud above your head weighs about five hundred tonnes.",
        "That is about a hundred elephants. And it does not fall. How can that be?",
        "The drops are so small that the air almost carries them.",
        "They fall more slowly than you walk down the stairs.",
        "Tell me in the comments if you would have guessed it.",
    ],
};

/** The recorder keeps no more, and the driver of this Mac takes no more. */
const AT_MOST_SEC = 30;
const LONG_ENOUGH_SEC = 20;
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
    record: recordPcmClip,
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
            micLauncher: installedGenesisAppLauncher() ?? undefined,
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
    language: Language;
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
    const loads = bytes > 0 ? [`It loads ${formatBytes(bytes)} first.`] : [];
    const sends = sendsTo
        ? [`The recording is sent to ${sendsTo}, and the voice stays there until you forget it.`]
        : [];
    return [whose, ...loads, ...sends].join(" ");
}

/** Each new line once: a load says every tenth part of it. */
function newLines(say: (line: string) => void): (share: number | null, words: string) => void {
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
    language: Language;
    ways: readonly OwnVoiceWay[];
    /** All the ways that he chose, for the names. Absent: `ways`. */
    among?: readonly OwnVoiceWay[];
    writtenConsent?: boolean;
    ask(question: string): Promise<boolean>;
    agent?: string | null;
    learnerOf?: LearnerOf;
    signal?: AbortSignal;
    say?(line: string): void;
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
}: LearnWays): Promise<{ voices: LearnedVoice[]; failed: { way: OwnVoiceWay; why: string }[] }> {
    const kind = writtenConsent ? "written-consent" : "own-voice";
    const voices: LearnedVoice[] = [];
    const failed: { way: OwnVoiceWay; why: string }[] = [];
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
        const bytes = group.reduce((sum, { loadsBytes }) => sum + loadsBytes, 0);

        if (!(await ask(learnQuestion(writtenConsent, bytes, group[0].learner)))) {
            continue;
        }

        const consent = personConsent({ kind, sendsTo, agent });

        for (const { way, learner, loadsBytes } of group) {
            try {
                voices.push(
                    await learnOwnVoice({
                        recording,
                        name: voiceNameOf({ name, way, among }),
                        language,
                        way,
                        consent,
                        loadsBytes,
                        signal,
                        learner,
                        progress: newLines(say),
                    })
                );
            } catch (error) {
                signal?.throwIfAborted();
                // One way that fails takes nothing from the others.
                failed.push({ way, why: error instanceof Error ? error.message : String(error) });
            }
        }
    }

    return { voices, failed };
}

/** The name, the language and the ways that no flag gave. Null: he left. */
async function askMissing({
    flags,
    learnerOf,
}: {
    flags: { name: string; language: Language | null; ways: OwnVoiceWay[] | null };
    learnerOf: LearnerOf;
}): Promise<{ name: string; language: Language; ways: OwnVoiceWay[] } | null> {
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
        options: offered.map(({ id, title, missing, sendsTo }) => ({
            value: id,
            label: title,
            hint: sendsTo ? `sent to ${sendsTo}` : missing ? `loads ${missing.size}` : "ready",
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
    flags,
    signal,
    agent = agentHere(),
    learnerOf = voiceLearner,
    terminal,
    say,
}: {
    recording?: string;
    flags: LearnFlags;
    signal?: AbortSignal;
    agent?: string | null;
    learnerOf?: LearnerOf;
    terminal?: VoiceTerminal;
    say?(line: string): void;
}): Promise<LearnedVoice[]> {
    const languages = given("--language", flags.language, OWN_VOICE_LANGUAGES);
    const ways = given("--way", flags.way, OWN_VOICE_WAYS);

    if (flags.name !== undefined && !flags.name.trim()) {
        throw new Error("--name is empty. Give the voice a name.");
    }

    if (languages && languages.length > 1) {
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
        const language = languages?.[0] ?? null;
        const file =
            recording ?? (await recordAtTerminal({ folder, language: language ?? "cs", hint, signal, terminal }));
        const asked = file
            ? await askMissing({ flags: { name: flags.name?.trim() ?? "", language, ways }, learnerOf })
            : null;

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
