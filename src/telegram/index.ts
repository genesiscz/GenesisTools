import { runTool } from "@genesiscz/utils/cli";
import { Command } from "commander";
import { registerConfigureCommand } from "./commands/configure";
import { registerContactsCommand } from "./commands/contacts";
import { registerHistoryCommand } from "./commands/history";
import { registerListenCommand } from "./commands/listen";
import { registerLoginCommand } from "./commands/login";
import { registerWatchCommand } from "./commands/watch";

const program = new Command();
program
    .name("telegram")
    .description("Telegram MTProto user client — listen for messages and auto-respond")
    .version("1.0.0")
    .showHelpAfterError(true);

registerConfigureCommand(program);
registerLoginCommand(program);
registerListenCommand(program);
registerContactsCommand(program);
registerHistoryCommand(program);
registerWatchCommand(program);

await runTool(program, { tool: "telegram" });
