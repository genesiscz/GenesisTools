#!/usr/bin/env bun

import { registerAuthCommand } from "@app/ms-teams/commands/auth";
import { registerCallsCommand } from "@app/ms-teams/commands/calls";
import { registerConversationsCommand } from "@app/ms-teams/commands/conversations";
import { registerDoctorCommand } from "@app/ms-teams/commands/doctor";
import { registerFilesCommand } from "@app/ms-teams/commands/files";
import { registerMcpCommand } from "@app/ms-teams/commands/mcp";
import { registerMeetingsCommand } from "@app/ms-teams/commands/meetings";
import { registerMembersCommand } from "@app/ms-teams/commands/members";
import { registerMentionsCommand } from "@app/ms-teams/commands/mentions";
import { registerPeopleCommand } from "@app/ms-teams/commands/people";
import { registerRepairCommand } from "@app/ms-teams/commands/repair";
import { registerSearchCommand } from "@app/ms-teams/commands/search";
import { registerShowCommand } from "@app/ms-teams/commands/show";
import { registerSyncCommand } from "@app/ms-teams/commands/sync";
import { registerTranscriptsCommand } from "@app/ms-teams/commands/transcripts";
import { enhanceHelp, isInteractive, runTool } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { registerRichCopyCommand } from "@genesiscz/utils/markdown/rich/cli";
import { Command } from "commander";

const program = new Command();
program
    .name("ms-teams")
    .description("Read Microsoft Teams chats from the local desktop cache, and repair a stale live IndexedDB")
    .version("1.0.0")
    .showHelpAfterError(true);

registerSyncCommand(program);
registerDoctorCommand(program);
registerAuthCommand(program);
registerRepairCommand(program);
registerConversationsCommand(program);
registerShowCommand(program);
registerSearchCommand(program);
registerPeopleCommand(program);
registerMembersCommand(program);
registerFilesCommand(program);
registerCallsCommand(program);
registerMeetingsCommand(program);
registerMentionsCommand(program);
registerTranscriptsCommand(program);
registerMcpCommand(program);
registerRichCopyCommand(program, { tool: toolCommand("ms-teams"), profile: "teams" });

program.action(() => {
    if (!isInteractive()) {
        program.help();
        return;
    }

    program.help();
});

enhanceHelp(program);

await runTool(program, { tool: "ms-teams" });
