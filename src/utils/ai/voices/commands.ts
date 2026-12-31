import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { saidYes } from "@genesiscz/utils/cli/person-yes";
import { gt } from "@genesiscz/utils/genesis-tools";
import { voiceForgetCommand, voicePartCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { voiceLearner } from "./learners";
import { chooseModelPart, loadModelPart, type ModelPart, removeModelPart, voiceModels } from "./models";
import { endVoice, sayProfiles, sayVoiceOf, speakForSay } from "./say-voice";
import { OWN_VOICE_LANGUAGES, OWN_VOICE_WAYS, type VoiceModelState } from "./schemas";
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
                const { id, name, language, way, held, provider, consent, learnedAt } = voice;
                const place = held ? voiceLearner(provider).title : "this Mac";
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
        .action(async (recording: string | undefined, flags: LearnFlags) => {
            if (refuseWithoutPerson("Learning a voice")) {
                return;
            }

            for (const { name, id } of await withInterrupt((signal) =>
                learnWithQuestions({ recording, flags, signal })
            )) {
                out.println(`The voice "${name}" is learned. Its id is ${id}.`);
            }
        });

    voice
        .command("forget <id>")
        .description("end a learned voice; one of this Mac goes to the trash, one at a service is deleted there")
        .option("--yes", "without the question; an agent gives this only after the person said yes")
        .action(async (id: string, flags: { yes?: boolean }) => {
            const { name, held, provider } = getLearnedVoice(id);
            const how = held
                ? `It is deleted at ${voiceLearner(provider).title}, and that cannot be undone.`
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
            out.println(`The voice "${name}" is forgotten.`);
        });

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
