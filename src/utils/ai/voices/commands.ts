import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { saidYes } from "@genesiscz/utils/cli/person-yes";
import { gt } from "@genesiscz/utils/genesis-tools";
import { voiceFilesCommand, voiceForgetCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { voiceLearner } from "./learners";
import { learningFiles, removeLearningFiles } from "./own-voice";
import { endVoice, sayProfiles, sayVoiceOf, speakForSay } from "./say-voice";
import { OWN_VOICE_LANGUAGES, OWN_VOICE_WAYS } from "./schemas";
import { turnVoiceService, voiceServices } from "./services";
import { getLearnedVoice, listLearnedVoices, spokenName } from "./store";
import { type LearnFlags, learnWithQuestions } from "./terminal";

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
            `${OWN_VOICE_WAYS.join(", ")}, or several with a comma; elevenlabs only after "voice service"`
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
        .command("files")
        .description("what is loaded only to learn a voice; it can go, and the next voice loads it again")
        .option("--remove", "to the trash; the learned voices stay and speak")
        .option("--yes", "without the question; an agent gives this only after the person said yes")
        .action(async (flags: { remove?: boolean; yes?: boolean }) => {
            const files = learningFiles();

            if (!files) {
                out.println("Nothing is loaded that only learning needs.");
                return;
            }

            if (!flags.remove) {
                out.println(`The files that only learning needs take ${files.size}. Take them away with --remove.`);
                return;
            }

            const after = "They go to the trash, so it can be undone for a while. The learned voices stay.";
            const isSure = await saidYes({
                yes: Boolean(flags.yes),
                what: `Removing ${files.size} of files for learning`,
                after,
                question: `Remove the files for learning (${files.size})? ${after}`,
                command: voiceFilesCommand(),
            });

            if (isSure) {
                await removeLearningFiles();
                out.println(`The files for learning are gone (${files.size}).`);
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
