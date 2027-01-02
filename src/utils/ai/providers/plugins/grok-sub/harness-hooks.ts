import { grokActiveSince } from "@genesiscz/utils/agent-sessions/readers/grok-active";
import { grokCompactedSince } from "@genesiscz/utils/agent-sessions/readers/grok-compaction";
import { grokCurrentModel } from "@genesiscz/utils/agent-sessions/readers/grok-model";
import { grokToolCalls } from "@genesiscz/utils/agent-sessions/readers/grok-tool-calls";
import type { HookFacts } from "@genesiscz/utils/harness/parts";

/** The Grok driver's `hooks` part. Grok runs Claude's hooks, and its diff-log entries are extended from its transcript. */
export const grokHooks: HookFacts = {
    diffLogFromTranscript: true,
    readToolCalls: grokToolCalls,
    activeSince: grokActiveSince,
    modsDrawDiffs: false,
    // Grok has no code mode whose calls lack a row.
    scriptCalls: null,
    // `~/.claude/settings.json` says nothing about the model a Grok session runs (2026-09-16: every grok row read "sonnet").
    settingsModel: false,
    currentModel: grokCurrentModel,
    // No Grok subagent id was established (2026-11-04 harness research), so no file belongs to one.
    subagentTranscript: () => null,
    // Not established: no Grok session ran when this was written (2027-01-02), so nothing is changed for it.
    pathFromSnapshot: false,
    honoursBareGlobQualifier: true,
    shellMarkers: [],
    // 🛑 Grok cannot show a diff. Observed 2026-09-22 on a real PostToolUse message: it prints the escape sequences as
    // literal text (`[1mUpdated` with the ESC byte eaten), and it cuts the message after about 200 characters, ending
    // `-impo… [+7768 chars]`. So one file header already overflows it, and no `maxMessageChars` or `highlight` setting
    // makes 200 characters a diff. The capture is skipped too, so a Grok session pays nothing for a render it cannot have.
    rendersAnsiDiffs: false,
    turnIsPromptId: false,
    // Grok reads the hook entries of `~/.claude/settings.json` (the same `PreToolUse`, `Notification`, … wiring).
    runsClaudeSettingsHooks: true,
    // No SubagentStart run was seen from it, so nothing is promised to its subagents.
    subagentStart: null,
    agentsTalkHint: (tool) =>
        `When agents must talk to each other WHILE they work, read the \`agents-talk\` skill and follow its Grok section: wrap \`${tool("agents login")}\` in the \`monitor\` tool (\`persistent: true\`), which pushes each mail line into the chat, and pass \`--session <id>\` explicitly on every \`${tool("agents")}\` call, because a grok worker's environment may be stripped. An idle grok subagent is not woken by its mail; the parent resumes it with \`spawn_subagent\` \`resume_from\`.`,
    promisesFileTracking: false,
    compactBoundaryRows: false,
    // Grok keeps only a compaction count (signals.json): 0 proves none happened, anything else reads as maybe.
    compactedSince: grokCompactedSince,
    homeBindsAccount: true,
    launchAuthFromAncestor: false,
    journalOmitsProvider: false,
    payload: {
        spelling: "camelCase",
        transcriptName: /[/\\]updates\.jsonl$/,
        nullTranscript: false,
        modelEvents: "every",
        // Turn-scoped Grok events carry `promptId` (grok-cli hooks guide); a subagent id is not established.
        turnIdField: "promptId",
        subagentIdField: null,
    },
};
