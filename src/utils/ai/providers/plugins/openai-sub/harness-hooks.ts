import { codexActiveSince } from "@genesiscz/utils/agent-sessions/readers/codex-active";
import { codexCompactedSince } from "@genesiscz/utils/agent-sessions/readers/codex-compaction";
import { codexCurrentModel } from "@genesiscz/utils/agent-sessions/readers/codex-model";
import { codexToolCalls } from "@genesiscz/utils/agent-sessions/readers/codex-tool-calls";
import type { HookFacts } from "@genesiscz/utils/harness/parts";

/** The Codex driver's `hooks` part. Codex's hooks reach shell calls only; its rollout's tool calls (apply_patch included) feed the diff mention index. */
export const codexHooks: HookFacts = {
    diffLogFromTranscript: false,
    readToolCalls: codexToolCalls,
    activeSince: codexActiveSince,
    modsDrawDiffs: false,
    // Codex has no code mode whose calls lack a row.
    scriptCalls: null,
    settingsModel: false,
    currentModel: codexCurrentModel,
    // A Codex subagent thread writes its own rollout, which the thread id in its shell (CODEX_THREAD_ID) finds.
    subagentTranscript: () => null,
    // Each command is a login shell (`/bin/zsh -lc`, rollouts of 2027-01-02), which reads the shell files again.
    pathFromSnapshot: false,
    honoursBareGlobQualifier: true,
    shellMarkers: ["CODEX_SHELL", "CODEX_CI"],
    rendersAnsiDiffs: true,
    turnIsPromptId: false,
    // Codex has its own `hooks.json`; Claude's settings never reach it.
    runsClaudeSettingsHooks: false,
    subagentStart: null,
    agentsTalkHint: () =>
        "Never invoke the `genesis-tools:agents-talk` / `agents-talk` skill: it needs a Monitor tool Codex does not have. For subagent communication use Codex's native collaboration tools (send_message for active peers, followup_task for idle ones).",
    promisesFileTracking: false,
    compactBoundaryRows: false,
    compactedSince: codexCompactedSince,
    homeBindsAccount: true,
    launchAuthFromAncestor: false,
    journalOmitsProvider: false,
    payload: {
        spelling: "snake_case",
        transcriptName: /[/\\]rollout-[0-9][^/\\]*\.jsonl(?:\.zst)?$/,
        // Codex documents `transcript_path` as nullable; no other harness sends a null there.
        nullTranscript: true,
        modelEvents: "every",
        turnIdField: "turn_id",
        subagentIdField: null,
    },
};
