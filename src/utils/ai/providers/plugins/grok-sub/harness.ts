import { isGrok, resolveGrokContext } from "@genesiscz/utils/agent/hosts/grok";
import { grokTurnState } from "@genesiscz/utils/agent-sessions/readers/grok-turn-state";
import { deferredLocator } from "@genesiscz/utils/harness/deferred";
import { interpreterScriptIndex } from "@genesiscz/utils/harness/interpreter-entry";
import type { HarnessDriver } from "@genesiscz/utils/harness/types";
import { grokHooks } from "./harness-hooks";
import { grokLaunch } from "./harness-launch";

import { grokWorker } from "./harness-worker";

/**
 * The Grok driver: what GenesisTools knows about the harness, part by part, each one the code its callers
 * read. Light on purpose: identity is data and each part is a lazy import, so reading the driver never loads a parser.
 */
export const grokHarness: HarnessDriver<"grok"> = {
    id: "grok",
    identity: {
        label: "Grok",
        binary: "grok",
        plugin: "grok-sub",
        aliases: ["grok-cli"],
        vendor: "xai",
        mark: {
            letter: "G",
            color: { red: 0.75, green: 0.75, blue: 0.78 },
            logo: "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815",
        },
    },
    parts: {
        locate: deferredLocator("grok-locate", "grokLocate"),
        parse: () => import("@genesiscz/utils/agent-sessions/readers/grok-parse").then((m) => m.grokParse),
        // Grok's chat history holds only the records of its turns.
        turnState: { read: grokTurnState, holdsTurn: (records) => records.length > 0 },
        launch: grokLaunch,
        transcript: {
            recordsTerminalEvent: true,
            pagesByTurnIndex: false,
            subagentsOnDisk: false,
            // Grok stamps a message in whole seconds.
            timestampResolutionMs: 1000,
            turnIdsEndWithRowUuid: false,
            keepsLiveRegistry: false,
        },
        exit: { command: "/exit" },
        hooks: grokHooks,
        host: {
            agent: "grok",
            sessionEnvKey: "GROK_SESSION_ID",
            pidEnvKey: null,
            // Not established for a Grok shell command (research note 2026-11-04); its hooks carry `toolUseId`.
            toolUseEnvKey: null,
            labelEnvKey: "AI_AGENT",
            effortEnvKey: null,
            // No per-thread id was established for a Grok subagent; it inherits the session id.
            sessionIsExecutingThread: false,
            rootSessionEnvKey: null,
            detects: isGrok,
            resolve: resolveGrokContext,
        },
        peer: {
            supported: false,
            reason: "a Grok process keeps its session id in the env of the stdio child it starts, and leaves no registry or open file another process can read",
        },
        process: {
            runsCli: ({ name, command }) =>
                name === "grok" ||
                /^grok-\d+(?:\.\d+)*(?:-[\w-]+)?$/.test(name) ||
                /\bgrok-cli\/dist\/index\.m?js\b/.test(command),
            cliEntryIndex: ({ name, command }) =>
                /^(?:node|bun)$/.test(name)
                    ? interpreterScriptIndex(command, (arg) =>
                          /(?:^|[/\\])(?:grok-cli[/\\]dist[/\\]index\.m?js|grok)$/.test(arg)
                      )
                    : /^(?:bash|sh|zsh)$/.test(name)
                      ? 1
                      : 0,
            headless: { flags: ["-p", "--prompt", "--prompt-file"], subcommands: [] },
        },
        worker: grokWorker,
        prompt: {
            supported: false,
            reason: "how the Grok TUI shows a draft in its prompt, and the keys that empty it, were not measured yet; a draft there is not taken out",
        },
        dialog: {
            supported: false,
            reason: "the keys of the Grok ask_user_question dialog were not measured live yet; answer it in the terminal",
        },
        approval: {
            permission: {
                supported: false,
                reason: "Grok 1.0.70 opened no permission dialog under the always-approve config when measured on 2026-11-04, so its keys are not known; answer it in the terminal",
            },
            plan: {
                supported: false,
                reason: "Grok 1.0.70 opened no permission dialog under the always-approve config when measured on 2026-11-04, so its keys are not known; answer it in the terminal",
            },
        },
    },
};
