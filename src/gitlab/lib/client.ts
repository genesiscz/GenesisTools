// Moved to @genesiscz/utils/gitlab/client (w_1x0q3c9c), so a tool reads GitLab without importing the gitlab tool.
// This copy of the tool lays its defaults.ts (a fork's host, project and token sources) over the client's neutral
// defaults here, so every gitlab command, which reaches the client through this module, keeps them.
import { defaults } from "@app/gitlab/lib/defaults";
import { setGitLabClientDefaults } from "@genesiscz/utils/gitlab/client";

setGitLabClientDefaults(defaults);

export * from "@genesiscz/utils/gitlab/client";
