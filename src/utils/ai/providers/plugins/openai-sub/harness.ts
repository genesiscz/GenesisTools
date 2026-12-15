import { isCodex, resolveCodexContext } from "@genesiscz/utils/agent/hosts/codex";
import { codexTurnState } from "@genesiscz/utils/agent-sessions/readers/codex-turn-state";
import { codexCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { deferredLocator, deferredPeerSession } from "@genesiscz/utils/harness/deferred";
import { interpreterScriptIndex } from "@genesiscz/utils/harness/interpreter-entry";
import type { HarnessDriver } from "@genesiscz/utils/harness/types";
import { codexHooks } from "./harness-hooks";
import { codexLaunch } from "./harness-launch";

import { codexWorker } from "./harness-worker";

/**
 * The Codex driver: what GenesisTools knows about the harness, part by part, each one the code its callers
 * read. Light on purpose: identity is data and each part is a lazy import, so reading the driver never loads a parser.
 */
export const codexHarness: HarnessDriver<"codex"> = {
    id: "codex",
    identity: {
        label: "Codex",
        binary: "codex",
        plugin: "openai-sub",
        aliases: ["codex-cli"],
        vendor: "openai",
        mark: {
            letter: "X",
            color: { red: 0.55, green: 0.75, blue: 0.95 },
            logo: "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z",
        },
    },
    parts: {
        locate: deferredLocator("codex-locate", "codexLocate"),
        parse: () => import("@genesiscz/utils/agent-sessions/readers/codex-parse").then((m) => m.codexParse),
        // A rollout holds only the records of its turns.
        turnState: { read: codexTurnState, holdsTurn: (records) => records.length > 0 },
        launch: codexLaunch,
        transcript: {
            recordsTerminalEvent: true,
            pagesByTurnIndex: false,
            subagentsOnDisk: false,
            timestampResolutionMs: 0,
            turnIdsEndWithRowUuid: false,
            keepsLiveRegistry: false,
            // Codex rollouts persist no approval request; only a live app-server client sees one.
        },
        exit: { command: "/quit" },
        hooks: codexHooks,
        host: {
            agent: "codex",
            sessionEnvKey: "CODEX_THREAD_ID",
            pidEnvKey: null,
            // Set on every tool command Codex runs (codex-rs protocol shell_environment.rs), one id per call.
            toolUseEnvKey: "CODEX_TOOL_CALL_ID",
            // Codex sets no label of its own; an AI_AGENT in its env is inherited from an outer host.
            labelEnvKey: null,
            effortEnvKey: null,
            // Every shell gets the id of the thread that runs it, a native subagent's own thread included.
            sessionIsExecutingThread: true,
            // The root session the root and its subagent threads share; equal to CODEX_THREAD_ID in a root session's
            // shell (two recorded runs on this Mac, 2026-11-04). A subagent shell's pair was not recorded live yet.
            rootSessionEnvKey: "CODEX_SESSION_ID",
            detects: isCodex,
            resolve: resolveCodexContext,
        },
        peer: deferredPeerSession("codex-peer", "codexPeerSession"),
        process: {
            runsCli: ({ name, command }) =>
                /^codex(?:-[\w-]+)?$/.test(name) || /@openai\/codex\/bin\/codex\.m?js\b/.test(command),
            cliEntryIndex: ({ name, command }) =>
                /^(?:node|bun)$/.test(name)
                    ? interpreterScriptIndex(command, (arg) =>
                          /(?:^|[/\\])(?:@openai[/\\]codex[/\\]bin[/\\]codex\.m?js|codex)$/.test(arg)
                      )
                    : /^(?:bash|sh|zsh)$/.test(name)
                      ? 1
                      : 0,
            headless: { flags: [], subcommands: ["exec", "e", "app-server", "mcp-server", "mcp", "proto"] },
        },
        worker: codexWorker,
        prompt: {
            supported: false,
            reason: "how the Codex TUI shows a draft in its prompt, and the keys that empty it, were not measured yet; a draft there is not taken out",
        },
        dialog: {
            supported: false,
            reason: "the keys of the Codex request_user_input dialog were not measured live yet; answer it in the terminal",
        },
        approval: {
            permission: {
                supported: false,
                reason: `the Codex TUI drew no approval dialog in a tmux pane when measured on 2026-11-04 (Codex 0.166.0), so its keys are not known; answer it in the terminal. A ${codexCommand()} worker is answered through its control channel instead`,
            },
            plan: {
                supported: false,
                reason: `the Codex TUI drew no approval dialog in a tmux pane when measured on 2026-11-04 (Codex 0.166.0), so its keys are not known; answer it in the terminal. A ${codexCommand()} worker is answered through its control channel instead`,
            },
        },
    },
};
