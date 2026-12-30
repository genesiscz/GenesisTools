import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { forgetVoice } from "@genesiscz/utils/ai/voices/learn";
import { voiceLearner } from "@genesiscz/utils/ai/voices/learners";
import { getLearnedVoice, listLearnedVoices, spokenName } from "@genesiscz/utils/ai/voices/store";
import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { agentHere, refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import {
    clipsVoiceFilesCommand,
    clipsVoiceForgetCommand,
    clipsVoiceModelCommand,
} from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { learningFiles, OWN_VOICE_LANGUAGES, OWN_VOICE_WAYS, removeLearningFiles } from "../lib/studio/own-voice";
import { downloadAnswer, missingModel, offersWithModel } from "../lib/studio/voice-model";
import { turnVoiceService, voiceServices } from "../lib/studio/voice-services";
import { type LearnFlags, learnWithQuestions } from "./own-voice-terminal";

/** Asks the person. An agent, and a run with nobody at the terminal, read what to ask and what to run after a yes. */
async function saidYes({
    yes,
    what,
    after,
    question,
    command,
}: {
    yes: boolean;
    what: string;
    /** What happens with it after the yes. */
    after?: string;
    question: string;
    command: string;
}): Promise<boolean> {
    const agent = agentHere() !== null;
    const answer = downloadAnswer({ yes, isAgent: agent, isTty: isInteractive() });

    if (answer === "ask") {
        return p.confirm({ message: question, initialValue: false });
    }

    if (answer === "refuse") {
        const text = [`${what} needs a yes of the person.`, after, `Ask, and only then run: ${command}`]
            .filter(Boolean)
            .join(" ");
        process.exitCode = 1;

        if (agent) {
            outputAgentInstructions({ text, severity: "error", stop: true });
        } else {
            out.log.error(text);
        }

        return false;
    }

    return true;
}

export function registerOwnVoice(studio: Command): void {
    const voice = studio.command("voice").description("voices learned from a recording");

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

            const columns = ["ID", "NAME", "LANGUAGE", "WAY", "KEPT AT", "A VIDEO NAMES IT", "CONSENT", "LEARNED"];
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
                command: clipsVoiceForgetCommand(id),
            });

            if (!isSure) {
                return;
            }

            await forgetVoice(id);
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
                command: clipsVoiceFilesCommand(),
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

export function registerVoiceModel(studio: Command): void {
    studio
        .command("voice-model")
        .description("the voices whose model has to be on this Mac: how large it is, and load it")
        .option("--yes", "load it without the question; an agent gives this only after the person said yes")
        .action(async (flags: { yes?: boolean }) => {
            for (const offer of offersWithModel()) {
                const missing = missingModel(offer);
                const voices = offer.shape.voices?.join(", ");

                if (!missing) {
                    out.println(`${offer.title} (${voices}) is on this Mac.`);
                    continue;
                }

                out.println(`${offer.title} (${voices}) is not on this Mac yet. It is ${missing.size}.`);
                const isSure = await saidYes({
                    yes: Boolean(flags.yes),
                    what: `Loading ${missing.size}`,
                    question: `Load ${missing.size} now?`,
                    command: `${clipsVoiceModelCommand()} --yes`,
                });

                if (!isSure) {
                    continue;
                }

                await withInterrupt((signal) =>
                    providerPlugin(offer.provider).media!.download!.load({
                        signal,
                        onFile: ({ path }, place, of) => out.log.info(`${place + 1}/${of}  ${path}`),
                    })
                );
                out.println(`${offer.title} is on this Mac now.`);
            }
        });
}
