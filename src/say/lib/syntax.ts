import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import type { CueId } from "@genesiscz/utils/ai/cues/catalog";
import { CUE_GROUP_TITLES, CUES_SHOWN, cueExample, cueLines, cueRules, cuesFor } from "@genesiscz/utils/ai/cues/guide";
import { cuesOf } from "@genesiscz/utils/ai/cues/perform";
import { readCues } from "@genesiscz/utils/ai/cues/read";
import { speechEngineFor, speechEngineIds } from "@genesiscz/utils/ai/providers/speech-engines";
import { agentHere } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable } from "@genesiscz/utils/table";
import type { Command } from "commander";

/** ElevenLabs performs more with its newer models than with the one that it takes by itself. */
const MODELS: Readonly<Record<string, readonly string[]>> = { elevenlabs: ["eleven_multilingual_v2", "eleven_v4"] };

interface Performer {
    provider: string;
    model: string | null;
    can: readonly CueId[];
}

function performers(): Performer[] {
    return speechEngineIds().flatMap((provider) =>
        (MODELS[provider] ?? [null]).flatMap((model) => {
            const engine = speechEngineFor(provider, model ? { modelId: model } : {});
            return engine ? [{ provider, model, can: cuesOf(engine) }] : [];
        })
    );
}

/** The voice that a call with the same options would speak with. */
export interface AskedVoice {
    name: string | null;
    provider: string;
    model: string | null;
    /** The options that chose it, for the example. */
    typed: readonly string[];
}

/** A text of pauses and moods with nothing to say. A laugh alone is something to say. */
export function hasNothingToSay(text: string): boolean {
    const { isPlain, pieces } = readCues(text);
    return !isPlain && pieces.every(({ is }) => is === "pause");
}

const writtenAs = (id: CueId) => (id === "emphasis" ? "*word*" : `[${id}]`);

/** The shorter of the two: what a voice does, or what it does not. */
function inWords(can: readonly CueId[]): string {
    const missing = CUES_SHOWN.filter(({ id }) => !can.includes(id));

    if (missing.length === 0) {
        return "all of them";
    }

    return missing.length < can.length
        ? `all but ${missing.map(({ id }) => writtenAs(id)).join(" ")}`
        : can.map(writtenAs).join(" ");
}

/** So many letters are a voice-over. A shorter text is a message, and nobody directs a message. */
const VOICE_OVER_LETTERS = 160;

/**
 * After a file is written: what the voice left out, and for an agent that wrote a voice-over without any cue, that there
 * are some. A person sees that in the help.
 */
export function tellAboutCues({
    text,
    note,
    provider,
    model,
    agent = agentHere,
}: {
    text: string;
    note?: string;
    provider: string;
    model?: string | null;
    agent?: () => string | null;
}): void {
    if (note) {
        out.println(`[say] ${note}`);
        return;
    }

    if (text.length < VOICE_OVER_LETTERS || !readCues(text).isPlain || agent() === null) {
        return;
    }

    const lines = cueLines(cuesFor(provider, model ?? null).map(({ id }) => id));
    outputAgentInstructions({
        severity: "info",
        stop: false,
        text: [
            "This voice-over has no cues, so every sentence sounds alike. This voice reads these in the text:",
            ...lines,
            `Put two to four where a speaker would change his voice, for example "[pause 0.6s]" before the last sentence. The rules: ${toolCommand("say syntax")}`,
        ].join("\n"),
    });
}

/** `askedVoice`: null when the call names no voice, and then every engine is shown. */
export function registerSyntaxCommand(program: Command, askedVoice: () => Promise<AskedVoice | null>): void {
    program
        .command("syntax")
        .description(
            "Cues in a text: pauses, pace, whisper, moods and stress. With --voice <name>: what that voice performs"
        )
        .option("--json", "print them as JSON")
        .action(async ({ json }: { json?: boolean }) => {
            const asked = await askedVoice();
            const shown = asked ? cuesFor(asked.provider, asked.model) : CUES_SHOWN;
            const can = shown.map(({ id }) => id);
            const voices = asked
                ? [{ name: asked.name, provider: asked.provider, model: asked.model, can }]
                : performers();

            if (json) {
                out.result({ cues: shown, rules: cueRules(can), voices, example: cueExample(can) });
                return;
            }

            if (asked) {
                const maker = asked.model ? `${asked.provider}, ${asked.model}` : asked.provider;
                out.println(`${asked.name ?? "The voice of your profile"} (${maker}) performs:`);
            }

            const cues = createBoxTable(["", "WRITE", "THE VOICE"], { rowRules: false });
            let last = "";

            for (const { group, id, about } of shown) {
                cues.push([group === last ? "" : CUE_GROUP_TITLES[group], writtenAs(id), about]);
                last = group;
            }

            out.println(cues.toString());
            out.println();
            out.println(
                cueRules(can)
                    .map((rule) => `- ${rule}`)
                    .join("\n")
            );
            out.println();

            if (asked) {
                const left = CUES_SHOWN.filter((cue) => !shown.includes(cue)).map(({ id }) => writtenAs(id));
                out.println(left.length > 0 ? `It leaves out ${left.join(" ")}.` : "It leaves nothing out.");
            } else {
                const table = createBoxTable(["VOICES OF", "PERFORM"], { rowRules: false });

                for (const { provider, model, can } of voices) {
                    table.push([model ? `${provider} (${model})` : provider, inWords(can)]);
                }

                out.println(table.toString());
                out.println("A cue that a voice does not do is left out, and the tool says which one.");
            }

            out.println();
            const speaker = asked?.typed ?? ["--voice", "<name>"];
            out.println(toolCommand("say", cueExample(can), "--output", "take.wav", ...speaker));
        });
}
