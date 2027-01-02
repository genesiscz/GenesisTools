/** `tools ai voices`: what a learned voice can be asked for at the AI layer. The rest is `tools say voice`. */
import { registerVoiceCopy } from "@genesiscz/utils/ai/voices/commands";
import type { Command } from "commander";

export function registerAiVoicesCommands(program: Command): void {
    registerVoiceCopy(program.command("voices").description("Learned voices; the other commands: tools say voice"));
}
