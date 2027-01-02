import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { saidYes } from "@genesiscz/utils/cli/person-yes";
import { clipsVoiceModelCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { missingModel, offersWithModel } from "../lib/studio/voice-model";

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
