import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { playBuffer } from "@genesiscz/utils/audio/playback";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { saidYes } from "@genesiscz/utils/cli/person-yes";
import { formatTimecode } from "@genesiscz/utils/format";
import { gt } from "@genesiscz/utils/genesis-tools";
import { sayVoiceCommand, voiceForgetCommand, voicePartCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { type PersonConsent, personConsent } from "./consent";
import { copyToGpu, gpuCopyQuestion, planGpuCopy } from "./copy";
import { meetingPeople, meetingSampleReader, ownerPieces, piecesSeconds, recordingFromPieces } from "./from-meetings";
import { voiceLearner } from "./learners";
import { chooseModelPart, loadModelPart, type ModelPart, removeModelPart, voiceModels } from "./models";
import {
    adoptRecording,
    getRecording,
    listRecordings,
    recordingSound,
    removeRecording,
    voicesOfRecording,
} from "./recordings";
import { endVoice, sayProfiles, sayVoiceOf, speakForSay } from "./say-voice";
import { OWN_VOICE_LANGUAGES, OWN_VOICE_WAYS, type OwnVoiceLanguage, type VoiceModelState } from "./schemas";
import { askToSend } from "./send-ask";
import { accountNameOf, takeBackSend } from "./sends";
import { turnVoiceService, voiceServices } from "./services";
import { getLearnedVoice, listLearnedVoices, spokenName } from "./store";
import { type LearnFlags, learnWithQuestions, newLines } from "./terminal";

function printModel({
    title,
    maker,
    licence,
    parameters,
    languages,
    about,
    page,
    folder,
    here,
    parts,
}: VoiceModelState) {
    out.println(`${title} by ${maker}, ${licence}, ${parameters} parameters`);
    out.println(`${about} Languages: ${languages}. ${page}`);
    out.println(here && folder ? `On this Mac: ${here.size} in ${folder}` : "Nothing of it is on this Mac.");
    const table = createBoxTable(["PART", "WHAT IT DOES", "SIZE", "ON THIS MAC", "IN USE"], { rowRules: false });

    for (const { id, title: does, size, missing, inUse } of parts) {
        const state = missing ? "no" : "yes";
        table.push([id, does, size.size, state, inUse === null ? "" : inUse ? "yes" : "no"]);
    }

    out.println(table.toString());
}

/** The part that a person typed. Two models can have one with the same name, and then nobody guesses. */
async function partNamed(id: string) {
    const models = await voiceModels();
    const found = models.flatMap((model) =>
        model.parts.filter((part) => part.id === id).map((part) => ({ model, part }))
    );

    if (found.length !== 1) {
        const known = models.flatMap(({ parts }) => parts.map((part) => part.id)).join(", ");
        throw new Error(
            `${found.length === 0 ? "There is no" : "More than one model has a"} part "${id}". The parts: ${known}`
        );
    }

    const [{ model, part }] = found;
    const which: ModelPart = { model: model.id, part: part.id };
    return { which, part, title: `${part.title}, ${model.title}`, page: model.page };
}

async function loadNamed(id: string, yes: boolean): Promise<void> {
    const { which, part, title, page } = await partNamed(id);

    if (!part.missing) {
        out.println(`"${title}" is on this Mac already.`);
        return;
    }

    const isSure = await saidYes({
        yes,
        what: `Loading ${part.missing.size}`,
        after: `It comes from ${page}.`,
        question: `Load "${title}"? It is ${part.missing.size} and comes from ${page}.`,
        command: voicePartCommand("load", id),
    });

    if (isSure) {
        const { bytes } = part.missing;
        await withInterrupt((signal) =>
            loadModelPart({ ...which, loadsBytes: bytes, signal, progress: newLines((line) => out.log.info(line)) })
        );
        out.println(`"${title}" is on this Mac.`);
    }
}

async function removeNamed(id: string, yes: boolean): Promise<void> {
    const { which, part, title } = await partNamed(id);
    const after = "It goes to the trash, so it can be undone for a while. The learned voices stay.";
    const isSure = await saidYes({
        yes,
        what: `Removing ${part.size.size} of a voice model`,
        after,
        question: `Remove "${title}" (${part.size.size})? ${after}`,
        command: voicePartCommand("remove", id),
    });

    if (isSure) {
        await removeModelPart(which);
        out.println(`"${title}" is gone from this Mac.`);
    }
}

interface ModelFlags {
    load?: string;
    remove?: string;
    use?: string;
    without?: string;
    yes?: boolean;
    json?: boolean;
}

const SOURCE_WORDS = { microphone: "microphone", file: "a file", meetings: "your meetings" } as const;
const PLAYED_AS: Record<string, string> = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg" };

const minutes = (seconds: number) => formatTimecode(seconds, { hours: "auto" });

function languageFlag(value: string): OwnVoiceLanguage {
    const found = OWN_VOICE_LANGUAGES.find((code) => code === value);

    if (!found) {
        throw new Error(`--language is ${OWN_VOICE_LANGUAGES.join(", ")}`);
    }

    return found;
}

interface AddFlags {
    person: string;
    language: string;
    text?: string;
    voice?: string[];
    writtenConsent?: boolean;
}

interface FromMeetingsFlags {
    dry?: boolean;
    language?: string;
    person?: string;
}

async function takeFromMeetings({ dry, language, person }: FromMeetingsFlags): Promise<void> {
    if (!dry && refuseWithoutPerson("Taking your voice out of meetings")) {
        return;
    }

    const spoken = dry ? undefined : languageFlag(language ?? "");
    const people = meetingPeople();

    for (const { name, samples, seconds, closed } of people) {
        const state = closed ?? "you";
        out.println(`${name}: ${samples} samples, ${minutes(seconds)}. ${state}`);
    }

    if (!people.some(({ owner }) => owner)) {
        out.println("Meetings has no confirmed voice sample of yours yet.");
        return;
    }

    const pieces = await ownerPieces({ reader: await meetingSampleReader() });
    const meetings = new Set(pieces.map(({ meeting }) => meeting)).size;
    out.println(`${pieces.length} clean pieces from ${meetings} meetings, ${minutes(piecesSeconds(pieces))} together.`);

    if (!spoken) {
        return;
    }

    const name = person?.trim() || (people.find(({ owner }) => owner)?.name ?? "Me");
    const consent = personConsent({ kind: "own-voice" });
    const { recording, isNew } = await recordingFromPieces({ pieces, person: name, language: spoken, consent });
    out.println(`${isNew ? "Saved as" : "This recording is there already:"} ${recording.id}`);
}

function registerRecordingCommands(voice: Command): void {
    const recordings = voice
        .command("recordings")
        .description("the library of spoken recordings, which a voice can be learned from again");

    recordings
        .command("list", { isDefault: true })
        .description("the recordings of the library")
        .option("--json", "print as JSON")
        .action((flags: { json?: boolean }) => {
            const all = listRecordings();

            if (flags.json) {
                out.result(all);
                return;
            }

            const table = createBoxTable(["ID", "NAME", "LANGUAGE", "LENGTH", "FROM", "TEXT", "SAVED"], {
                rowRules: false,
            });

            for (const { id, person, language, seconds, source, text, savedAt } of all) {
                const from = SOURCE_WORDS[source.kind];
                const day = savedAt.slice(0, 10);
                table.push([id, person, language, minutes(seconds), from, text.from, day]);
            }

            out.println(all.length > 0 ? table.toString() : "No recording yet.");
        });

    recordings
        .command("show <id>")
        .description("one recording with its text and the voices that were learned from it")
        .option("--json", "print as JSON")
        .action(async (id: string, flags: { json?: boolean }) => {
            const record = getRecording(id);
            const voices = voicesOfRecording(record);

            if (flags.json) {
                out.result({ ...record, path: recordingSound(record), voices: voices.map((row) => row.id) });
                return;
            }

            out.println(`${record.person}, ${record.language}, ${minutes(record.seconds)}, ${record.recordedAt}`);
            out.println(`From: ${SOURCE_WORDS[record.source.kind]}. Sound: ${recordingSound(record)}`);

            if (record.source.kind === "meetings") {
                out.println("It holds lines of meetings, so each service and account needs your yes.");
            }

            for (const { site, accountId, at } of record.sends ?? []) {
                const account = await accountNameOf(accountId);
                out.println(`May go to ${site} with your account "${account}", since ${at.slice(0, 10)}.`);
            }

            const learned = voices.map((row) => `${row.name} (${row.id})`).join(", ");
            out.println(`Voices: ${learned || "none"}`);
            out.println(record.text.full || "Nobody knows what is said in it.");
        });

    recordings
        .command("play <id>")
        .description("play a recording")
        .action(async (id: string) => {
            const sound = recordingSound(getRecording(id));
            const type = PLAYED_AS[extname(sound)] ?? "audio/wav";
            await playBuffer(readFileSync(sound), type, { wait: true });
        });

    recordings
        .command("add <file>")
        .description(
            "keep a file in the library; with --voice it is linked to voices learned from these very bytes, without it for a person only"
        )
        .requiredOption("--person <name>", "who speaks in it")
        .requiredOption("--language <code>", `what is spoken: ${OWN_VOICE_LANGUAGES.join(", ")}`)
        .option("--text <text>", "what is said in it")
        .option("--voice <id...>", "the learned voices that were learned from this file")
        .option("--written-consent", "somebody else speaks, and you have the written consent")
        .action(async (path: string, flags: AddFlags) => {
            if (!flags.voice && refuseWithoutPerson("Adding a recording")) {
                return;
            }

            const { recording, isNew, voices } = await adoptRecording({
                file: path,
                person: flags.person,
                language: languageFlag(flags.language),
                text: flags.text,
                voiceIds: flags.voice,
                writtenConsent: flags.writtenConsent,
            });
            out.println(`${isNew ? "Saved as" : "This recording is there already:"} ${recording.id}`);

            if (voices.length > 0) {
                out.println(`Linked to: ${voices.map(({ name }) => name).join(", ")}`);
            }
        });

    recordings
        .command("from-meetings")
        .description("your own voice out of the confirmed voice samples of meetings; saving it is for a person only")
        .option("--dry", "say what would be taken, and save nothing")
        .option("--language <code>", `what is spoken: ${OWN_VOICE_LANGUAGES.join(", ")}`)
        .option("--person <name>", "what the recording is called")
        .action(takeFromMeetings);

    recordings
        .command("take-back <id>")
        .description("take back where a recording, or a voice older than the library, may be sent")
        .option("--to <site>", "only this site")
        .action((id: string, { to }: { to?: string }) => {
            const kind = listRecordings().some((record) => record.id === id) ? "recording" : "voice";
            const taken = takeBackSend({ kind, id }, { site: to });
            out.println(
                taken > 0 ? "Taken back. The next time you are asked again." : "There was no yes to take back."
            );
        });

    recordings
        .command("remove <id>")
        .description("take a recording out of the library, into the trash; for a person only")
        .action(async (id: string) => {
            if (refuseWithoutPerson("Removing a recording")) {
                return;
            }

            const { person } = getRecording(id);
            const question = `Remove the recording of "${person}"? It goes to the trash. The learned voices stay.`;

            if ((await p.confirm({ message: question, initialValue: false, cancel: "back" })) !== true) {
                return;
            }

            removeRecording(id);
            out.println("The recording is gone from the library.");
        });
}

const COPY_PLACES = ["gpu"] as const;

/** `voice copy` under `tools say`, and `voices copy` under `tools ai`. A person only, as learning. */
export function registerVoiceCopy(parent: Command): void {
    parent
        .command("copy <voice>")
        .description("a copy of an exact voice that speaks on a rented GPU; for a person only")
        .requiredOption("--to [place]", 'where it speaks: "gpu"')
        .requiredOption("--name <name>", "what the copy is called")
        .action(async (wanted: string, { to, name }: { to: string | true; name: string }, command: Command) => {
            const names: string[] = [];

            for (let one: Command | null = command; one; one = one.parent) {
                names.unshift(one.name());
            }

            const place = await pickEnumFlag({
                flag: "--to",
                given: to,
                values: COPY_PLACES,
                tool: `tools ${names[0]}`,
                subcommand: names.slice(1),
            });

            if (!place) {
                return;
            }

            const found = sayVoiceOf(wanted);

            if (!found) {
                throw new Error(`There is no learned voice "${wanted}". The voices: voice list`);
            }

            const plan = await planGpuCopy({ id: found.id, model: "zonos3-small" });
            let consent: PersonConsent;

            if (plan.send) {
                // One question for the copy and for where its codes go. An agent gets the window for a person.
                const answer = await askToSend(plan.send, {
                    kind: plan.voice.consent.kind,
                    say: (line) => out.println(line),
                });

                if (!answer.ok) {
                    process.exitCode = 1;
                    out.println(answer.why);
                    return;
                }

                consent = answer.consent;
            } else {
                if (refuseWithoutPerson("Copying a voice to a rented GPU")) {
                    return;
                }

                const message = gpuCopyQuestion(plan);

                if ((await p.confirm({ message, initialValue: false, cancel: "back" })) !== true) {
                    return;
                }

                consent = personConsent({ kind: plan.voice.consent.kind, sendsTo: plan.site });
            }

            const copy = copyToGpu({ plan, name, consent });
            out.println(
                `The copy "${copy.name}" is made. "${sayVoiceCommand(copy.name)}" speaks with "${plan.voice.name}" while the GPU sleeps, and --wake starts it.`
            );
        });
}

/** The learned voices at the terminal: `tools say voice`. Another tool that uses them can register the same commands. */
export function registerVoiceCommands(parent: Command): void {
    const voice = parent.command("voice").description("voices learned from a recording");

    voice
        .command("open")
        .description("the Voices window, where a voice is recorded, learned and tried")
        .action(async () => {
            const opened = await gt.windows.open({ window: "--voices" });

            if (opened.status === "unreachable") {
                const [skipped] = opened.skipped;
                throw new Error([skipped?.reason, skipped?.fix?.command].filter(Boolean).join("\n"));
            }
        });

    voice
        .command("use [voice]")
        .description("speak the messages of a profile with a learned voice, named by its name or id")
        .option("--app <name>", "the profile", "default")
        .option("--back", "speak with what the profile had before")
        .action(async (name: string | undefined, { app, back }: { app: string; back?: boolean }) => {
            if (Boolean(name) === Boolean(back)) {
                throw new Error("Name a voice, or give --back");
            }

            const found = name ? sayVoiceOf(name) : null;

            if (name && !found) {
                throw new Error(`There is no learned voice "${name}". The voices: voice list`);
            }

            await speakForSay({ app, id: found?.id ?? null });
            const now = (await sayProfiles()).find((profile) => profile.app === app);
            out.println(`The profile "${app}" speaks with: ${now?.speaksWith ?? "the voice of macOS"}`);
        });

    voice
        .command("list")
        .description("the learned voices")
        .option("--json", "print as JSON")
        .action((flags: { json?: boolean }) => {
            const voices = listLearnedVoices();

            if (flags.json) {
                out.result(voices);
                return;
            }

            const columns = ["ID", "NAME", "LANGUAGE", "WAY", "KEPT AT", "SPOKEN AS", "CONSENT", "LEARNED"];
            const table = createBoxTable(columns, { rowRules: false });

            for (const voice of voices) {
                const { id, name, language, way, held, rented, provider, consent, learnedAt } = voice;
                const place = held || rented ? voiceLearner(provider).title : "this Mac";
                table.push([id, name, language, way, place, spokenName(voice), consent.kind, learnedAt.slice(0, 10)]);
            }

            out.println(voices.length > 0 ? table.toString() : "No learned voice yet.");
        });

    voice
        .command("learn [recording]")
        .description(
            "learn a voice: records you when no recording is given, and asks for what is missing; for a person only"
        )
        .option("--name <name>", "what the voice is called")
        .option("--language [code]", `what is said in the recording: ${OWN_VOICE_LANGUAGES.join(", ")}`)
        .option(
            "--way [ways]",
            `${OWN_VOICE_WAYS.join(", ")}, or several with a comma; elevenlabs and zyphra only after "voice service"`
        )
        .option("--written-consent", "somebody else speaks, and you have the written consent")
        .option("--from <recording>", "learn from a recording of the library, by its id: see voice recordings")
        .action(async (recording: string | undefined, flags: LearnFlags & { from?: string }) => {
            if (refuseWithoutPerson("Learning a voice")) {
                return;
            }

            const { from } = flags;

            for (const { name, id } of await withInterrupt((signal) =>
                learnWithQuestions({ recording, from, flags, signal })
            )) {
                out.println(`The voice "${name}" is learned. Its id is ${id}.`);
            }
        });

    registerVoiceCopy(voice);

    voice
        .command("forget <id>")
        .description("end a learned voice; one of this Mac goes to the trash, one at a service is deleted there")
        .option("--yes", "without the question; an agent gives this only after the person said yes")
        .action(async (id: string, flags: { yes?: boolean }) => {
            const { name, held, rented, provider } = getLearnedVoice(id);
            const how = held
                ? `It is deleted at ${voiceLearner(provider).title}, and that cannot be undone.`
                : rented
                  ? "Only the copy on this Mac goes, to the trash. Nothing of it is kept at the company."
                  : "It goes to the trash, so it can be undone for a while.";
            const isSure = await saidYes({
                yes: Boolean(flags.yes),
                what: `Forgetting the voice "${name}"`,
                after: how,
                question: `Forget the voice "${name}"? ${how}`,
                command: voiceForgetCommand(id),
            });

            if (!isSure) {
                return;
            }

            await endVoice({ id });
            out.println(`The voice "${name}" is forgotten. Its recording stays in the library: voice recordings list`);
        });

    registerRecordingCommands(voice);

    voice
        .command("models")
        .description("the models that learn and speak on this Mac: what they are, how large, and what of them is here")
        .option("--load <part>", "load a part; it says how large it is and asks first")
        .option("--remove <part>", "a part to the trash; the learned voices stay")
        .option("--use <part>", "speak with a part that is a choice, such as full-sound")
        .option("--without <part>", "speak without it again")
        .option("--yes", "without the question; an agent gives this only after the person said yes")
        .option("--json", "print as JSON")
        .action(async (flags: ModelFlags) => {
            const asked = [flags.load, flags.remove, flags.use, flags.without].filter((part) => part !== undefined);

            if (asked.length > 1) {
                throw new Error("Give one of --load, --remove, --use and --without");
            }

            if (flags.load) {
                await loadNamed(flags.load, Boolean(flags.yes));
                return;
            }

            if (flags.remove) {
                await removeNamed(flags.remove, Boolean(flags.yes));
                return;
            }

            const chosen = flags.use ?? flags.without;

            if (chosen) {
                const { which, title } = await partNamed(chosen);
                chooseModelPart({ ...which, on: flags.use !== undefined });
                out.println(`The voices speak ${flags.use ? "with" : "without"} "${title}".`);
                return;
            }

            const models = await voiceModels();

            if (flags.json) {
                out.result(models);
                return;
            }

            for (const model of models) {
                printModel(model);
            }
        });

    voice
        .command("service [name]")
        .description("the services that can learn a voice when the recording is sent to them; all are off at first")
        .option("--on", "offer it in the terminal and in the window; for a person only, and nothing is sent by this")
        .option("--off", "do not offer it; its voices stay until you forget them")
        .action(async (name: string | undefined, flags: { on?: boolean; off?: boolean }) => {
            const services = await voiceServices();
            const service = services.find(({ provider }) => provider === name);

            if (name && !service) {
                throw new Error(
                    `There is no such service: ${name}. Known: ${services.map((row) => row.provider).join(", ")}`
                );
            }

            if (Boolean(flags.on) !== Boolean(flags.off)) {
                if (!service) {
                    throw new Error("Name the service, for example: voice service elevenlabs --on");
                }

                if (refuseWithoutPerson("Turning a voice service on or off")) {
                    return;
                }

                turnVoiceService(service.provider, Boolean(flags.on));
            }

            for (const { title, site, on, why } of await voiceServices()) {
                out.println(
                    `${title} is ${on ? "on" : "off"}. A recording is sent to ${site} only after your yes.${why ? ` ${why}` : ""}`
                );
            }
        });
}
