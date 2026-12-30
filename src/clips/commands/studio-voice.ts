import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { personConsent } from "@genesiscz/utils/ai/voices/consent";
import { forgetVoice } from "@genesiscz/utils/ai/voices/learn";
import { voiceLearner } from "@genesiscz/utils/ai/voices/learners";
import { getLearnedVoice, listLearnedVoices } from "@genesiscz/utils/ai/voices/store";
import type { LearnedVoice, VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { agentHere, refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { formatBytes } from "@genesiscz/utils/format";
import { clipsVoiceForgetCommand, clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import {
    learnerOfWay,
    learnOwnVoice,
    mayLearn,
    OWN_VOICE_LANGUAGES,
    OWN_VOICE_WAYS,
    spokenName,
} from "../lib/studio/own-voice";
import { downloadAnswer, missingModel, offersWithModel } from "../lib/studio/voice-model";
import { turnVoiceService, voiceServices } from "../lib/studio/voice-services";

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

export interface LearnFlags {
    name: string;
    language: string;
    way: string;
    writtenConsent?: boolean;
}

/**
 * Asks and then learns. Who is at the terminal comes from the process (`agentHere`), and the command passes nothing else:
 * only a test gives its own answer and its own caller.
 */
export async function learnInTerminal({
    recording,
    flags,
    ask,
    agent = agentHere(),
    learner: given,
    signal,
    say = (line: string) => out.log.info(line),
}: {
    recording: string;
    flags: LearnFlags;
    ask(question: string): Promise<boolean>;
    agent?: string | null;
    learner?: VoiceLearner;
    signal?: AbortSignal;
    say?(line: string): void;
}): Promise<LearnedVoice | null> {
    const way = OWN_VOICE_WAYS.find((known) => known === flags.way);
    const language = OWN_VOICE_LANGUAGES.find((known) => known === flags.language);

    if (!way || !language) {
        throw new Error(
            !way ? `--way is ${OWN_VOICE_WAYS.join(", ")}` : `--language is ${OWN_VOICE_LANGUAGES.join(", ")}`
        );
    }

    const learner = given ?? learnerOfWay(way);
    const kind = flags.writtenConsent ? "written-consent" : "own-voice";
    // Refused before the question, so an agent never reads it as something to answer.
    const loadsBytes = await mayLearn({ recording, way, loadsBytes: Number.POSITIVE_INFINITY, learner });
    const consent = () => personConsent({ kind, sendsTo: learner.sendsTo, agent });
    consent();

    if (!(await ask(learnQuestion(Boolean(flags.writtenConsent), loadsBytes, learner)))) {
        return null;
    }

    return learnOwnVoice({
        recording,
        name: flags.name.trim(),
        language,
        way,
        consent: consent(),
        loadsBytes,
        signal,
        learner,
        progress: (_, words) => say(words),
    });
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
        .command("learn <recording>")
        .description(
            "learn a voice from a recording of 20 to 30 seconds (1 to 2 minutes for elevenlabs); for a person only"
        )
        .requiredOption("--name <name>", "what the voice is called")
        .option("--language <code>", `what is said in the recording: ${OWN_VOICE_LANGUAGES.join(", ")}`, "cs")
        .option("--way <way>", `${OWN_VOICE_WAYS.join(", ")}; elevenlabs only after "voice service"`, "fingerprint")
        .option("--written-consent", "somebody else speaks, and you have the written consent")
        .action(async (recording: string, flags: LearnFlags) => {
            if (refuseWithoutPerson("Learning a voice")) {
                return;
            }

            const learned = await withInterrupt((signal) =>
                learnInTerminal({
                    recording,
                    flags,
                    signal,
                    ask: (message) => p.confirm({ message, initialValue: false }),
                })
            );

            if (learned) {
                out.println(`The voice "${learned.name}" is learned. Its id is ${learned.id}.`);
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
            const agent = agentHere() !== null;
            const answer = downloadAnswer({ yes: Boolean(flags.yes), isAgent: agent, isTty: isInteractive() });

            if (answer === "refuse") {
                const hint = clipsVoiceForgetCommand(id);
                const text = `Forgetting the voice "${name}" needs a yes of the person. ${how} Ask, and only then run: ${hint}`;
                process.exitCode = 1;

                if (agent) {
                    outputAgentInstructions({ text, severity: "error", stop: true });
                } else {
                    out.log.error(text);
                }

                return;
            }

            if (
                answer === "ask" &&
                !(await p.confirm({ message: `Forget the voice "${name}"? ${how}`, initialValue: false }))
            ) {
                return;
            }

            await forgetVoice(id);
            out.println(`The voice "${name}" is forgotten.`);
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
                const agent = agentHere() !== null;
                const answer = downloadAnswer({ yes: Boolean(flags.yes), isAgent: agent, isTty: isInteractive() });

                if (answer === "refuse") {
                    const hint = `${clipsVoiceModelCommand()} --yes`;
                    const text = `Loading ${missing.size} needs a yes of the person. Ask, and only then run: ${hint}`;
                    process.exitCode = 1;

                    if (agent) {
                        outputAgentInstructions({ text, severity: "error", stop: true });
                    } else {
                        out.log.error(text);
                    }

                    continue;
                }

                if (
                    answer === "ask" &&
                    !(await p.confirm({ message: `Load ${missing.size} now?`, initialValue: false }))
                ) {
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
