import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { isInteractive } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { agentHere } from "@genesiscz/utils/cli/person";
import { clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import { downloadAnswer, missingModel, offersWithModel } from "../lib/studio/voice-model";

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
