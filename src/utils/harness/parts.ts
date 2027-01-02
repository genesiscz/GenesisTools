import type { AgentRuntimeContext } from "@genesiscz/utils/agent/context";
import type { ResumeOptions } from "@genesiscz/utils/agent-sessions/resume-argv";
import type { ActiveSessionsRead, ToolCallsRead } from "@genesiscz/utils/agent-sessions/types";
import type { ApprovalKeyMap } from "@genesiscz/utils/agents/approvals/keys";
import type { DialogKeyMap } from "@genesiscz/utils/agents/dialogs/keys";
import type {
    FolderReads,
    HarnessRoots,
    RankedHit,
    ResolvedTranscript,
    TranscriptSource,
} from "@genesiscz/utils/ai/transcripts/resolve";
import type { TitledSession, TitleSearch } from "@genesiscz/utils/ai/transcripts/session-title";
import type { JsonRecord, TurnSnapshot, TurnStateInput } from "@genesiscz/utils/ai/transcripts/turn-state-types";
import type { TranscriptTurn } from "@genesiscz/utils/ai/transcripts/types";
import type { WorkerCapabilities } from "@genesiscz/utils/worker/capabilities";

/**
 * The contracts of the coding-agent parts whose implementation can live in `@genesiscz/utils`, next to the
 * provider plugin (plan "Plugenize the harnesses", section 2.7, refreshed 2026-10-30). Type-only on purpose: a
 * driver's parts are lazy loaders, and importing this module costs nothing at run time.
 *
 * Each contract is written from the code it wraps, not invented: the turn-state reader returns the existing
 * `TurnSnapshot`. The history reader is not a part: it is `ProviderPlugin.codingAgent`, reached through
 * `resolveHistoryProvider`, the one door to it. A per-harness table whose code lives in
 * a tool (`src/cmux`, `src/question`, `src/ai-spend`, `src/mcp-manager`, `src/hub`, the worker drivers) stays in that
 * tool, keyed by `HarnessId`, because `src/utils/**` never imports `@app/*`.
 */

/**
 * C: where a harness keeps its transcripts, and how a query or an absolute path maps to a session. Synchronous,
 * because `resolveTranscriptsWith` and `resolveCodexNative` are; each locator gets only its own harness's roots
 * (`HarnessRoots`, the caller's injection over `defaultRoots`) and reads only through `FolderReads`, so the batch memo
 * counts every read.
 */
export interface TranscriptLocator {
    /** Where the harness keeps its transcripts on this machine, every home the history reader lists included. */
    defaultRoots(): HarnessRoots;
    /** The roots a transcript path of the harness can sit under, in the order a path is matched against them. */
    pathRoots(roots: HarnessRoots): { root: string; source: TranscriptSource }[];
    /** The session a transcript file of the harness names. */
    sessionOfPath(file: { source: TranscriptSource; stem: string; filePath: string }): ResolvedTranscript;
    /** Every transcript of the harness whose id equals or starts with `query`, with its modification time. */
    find(query: string, roots: HarnessRoots, fs: FolderReads): RankedHit[];
    /** The native transcript a headless worker of the harness writes beside its own log, or null when it writes none. */
    workerNative(worker: ResolvedTranscript, fs: FolderReads): ResolvedTranscript | null;
    /** The transcript roots inside one provider home of the harness (a session's own source home). */
    rootsOfHome(home: string): Partial<HarnessRoots>;
    /** Every session the harness gave a title, read where it keeps titles (`findSessionsByTitle` ranks them). */
    titledSessions(search: TitleSearch): TitledSession[];
    /**
     * The transcript of one known session of a calling process, found from the CALLER's own environment (its home
     * override) and cwd, with a bounded search: a direct path first, then the narrowest scan the harness allows. Null
     * when this machine has no such file. The agent identity's transcript facet and the failure record read it.
     */
    callerTranscript(query: CallerTranscriptQuery): string | null;
}

/** What `TranscriptLocator.callerTranscript` is asked: one session of one caller. */
export interface CallerTranscriptQuery {
    readonly sessionId: string;
    /** The caller's environment. A remote caller's is unknown, so it passes `{}` and gets the default homes. */
    readonly env: NodeJS.ProcessEnv;
    /** The folders the session may have started in, nearest first (its cwd, then its repo root). */
    readonly cwds: readonly string[];
    /** The user home the default agent homes sit under; tests pass a fixture. */
    readonly home?: string;
    /** The clock a date-bounded search counts back from. */
    readonly now: Date;
}

/** D: transcript lines to the provider-neutral turns every renderer reads. */
export interface TranscriptParser {
    /** The turns of one transcript file (`index` numbers a chain of files, earliest first). */
    fromFile(resolved: ResolvedTranscript, path: string, index: number): Promise<TranscriptTurn[]>;
    /**
     * The turns of some of a transcript's lines (the end of a file too large to parse whole). Claude has its own tail
     * reader too (`lastClaudeAssistantText` in hub/lib/widget/snapshot.ts), and the widget reads every harness here.
     */
    fromLines(resolved: ResolvedTranscript, lines: readonly string[]): TranscriptTurn[];
    /**
     * Tool call id -> its full input as one string, for the calls in `text` (a session file or its tail). A harness
     * whose lines are not read for full inputs returns an empty map, and its calls keep their preview.
     */
    toolInputKeys(text: string): Map<string, string>;
}

/** E: the state of the newest turn, read from a bounded tail of the transcript. */
export interface TurnStateReader {
    read(input: TurnStateInput): TurnSnapshot;
    /**
     * Whether these tail records hold a record of the conversation. A tail of bookkeeping alone says nothing about the
     * last turn (a Claude session idle for days, while every plugin reload appends a notice), so `readTurnState`
     * reads a longer tail then. Each harness answers by what its own reader counts as turn evidence: every log also
     * holds records written after a turn (Codex token counts, Grok `hook_*` updates).
     */
    holdsTurn(records: ReadonlyArray<JsonRecord>): boolean;
    /** How many tail bytes the reader needs; `TURN_TAIL_BYTES` when absent. */
    readonly tailBytes?: number;
}

/** How a flag takes its value: none, a required next word (or `=value`), or only an `=value`. */
export type FlagArity = "none" | "value" | "optional";

/** What a new interactive session starts with: the account to pin (empty or absent for none), and the first prompt. */
export interface StartOptions {
    readonly account?: string;
    readonly prompt?: string;
}

/** G: the command line that resumes a session. Single source for TS and (P7) the Swift generator. */
export interface LaunchRecipe {
    /** Argv that resumes an interactive TUI session, through `tools <agent>` when an account is pinned. */
    resumeArgv(sessionId: string, options: ResumeOptions): string[];
    /**
     * Argv that starts a new interactive session in a terminal (the hub's "New session" sheet, via `Harness.swift`),
     * with the first prompt when one is given.
     */
    startArgv(options: StartOptions): string[];
    /** Whether `startArgv` pins `options.account`; the hub shows its account field only then. */
    readonly startPinsAccount: boolean;
    /**
     * Whether `tools <agent> cmux open-session` resumes a session into a chosen cmux pane under its own account;
     * otherwise the hub types `resumeArgv` into the pane.
     */
    readonly cmuxOpenSession: boolean;
    /**
     * The flags the agent itself accepts and a resume may carry over from the command that started the tab, read
     * from the agent's own `--help`. Left out on purpose: the model (a session can switch models, so the tab's start
     * flag would pin the wrong one), every resume, continue, fork and session-id flag (the resume sets its own),
     * headless output (`-p`, `--print`, `--output-format`), the directory (the restore types its own `cd`), and help
     * or version.
     */
    readonly resumeFlags: Readonly<Record<string, FlagArity>>;
    /**
     * How the agent's own binary reads a resume target, directly or after a wrapper's `--`: a flag (`--resume`, `-r`),
     * or a `resume` subcommand (Codex); `render` writes that target for a session id.
     */
    readonly resumeSyntax: {
        readonly flags: readonly string[];
        readonly subcommand: boolean;
        render(sessionId: string): string;
    };
    /**
     * The question the launcher of `startArgv` and `resumeArgv` shows in the terminal after the agent quit, as a
     * plain-text screen reads, and the key that declines it; null when the launcher asks nothing. A tool that quits
     * the agent to type its own next command (`tools cmux agents restart`) declines it.
     */
    readonly quitQuestion: { readonly shows: RegExp; readonly decline: string } | null;
    /**
     * The question the agent itself asks on its exit command while it still runs background work, as a plain-text
     * screen reads; null when it exits without one. `accept` ends that work and exits, `decline` keeps the session
     * open, and `items` names what would stop.
     */
    readonly exitQuestion: ExitQuestion | null;
}

export interface ExitQuestion {
    /** Matches only while `accept` would take the option that exits. */
    readonly shows: RegExp;
    readonly accept: string;
    readonly decline: string;
    items(screen: string): string[];
}

/** D, F, T: static facts about the shape of a harness's transcript, which readers and renderers branch on. */
export interface TranscriptFacts {
    /**
     * Whether the transcript records a terminal event (a turn's end or error). A Claude session file records none, so
     * a missing one says nothing about its state; for the others a missing one means the turn still runs.
     */
    readonly recordsTerminalEvent: boolean;
    /**
     * Whether the native session file is read by turn through the turn index (`turn-index.ts`), so a reader pages it
     * without parsing the whole file. Only Claude's is (its rows carry the turn structure); Codex and Grok parse once
     * per read and page from memory (`transcriptSnapshot`).
     */
    readonly pagesByTurnIndex: boolean;
    /** Whether the harness writes a session's sub-agents beside it (Claude's `<session>/subagents/`). */
    readonly subagentsOnDisk: boolean;
    /**
     * How coarse the transcript's timestamps are, in ms: 0 when it stamps milliseconds, 1000 when it stamps seconds
     * (Grok), so a wait compares a send time with that much slack.
     */
    readonly timestampResolutionMs: number;
    /** Whether a turn id ends with `:<row uuid>`, so a message anchor finds its turn by the row's uuid (Claude). */
    readonly turnIdsEndWithRowUuid: boolean;
    /**
     * Whether the harness keeps a registry of its running sessions (Claude Code's `~/.claude/sessions`), so a session
     * row's liveness can be read from it instead of guessed.
     */
    readonly keepsLiveRegistry: boolean;
}

/**
 * The harness's prompt in a terminal pane, for a tool that must not lose what a person typed there: how a draft reads
 * off the screen and the keys that empty the prompt; or `supported: false` with the reason, and a draft of such a
 * harness is never taken out of its prompt.
 */
export type PromptPane =
    | {
          readonly supported: true;
          /** The prompt's text on a plain-text screen ("" for an empty prompt); null when the screen shows no prompt. */
          read(screen: string): { text: string } | null;
          /** The keys that empty the prompt and send nothing. */
          readonly clearKeys: readonly string[];
          /** What the prompt shows in place of a long pasted text; null when it always shows the text. */
          readonly pasteMark: RegExp | null;
      }
    | { readonly supported: false; readonly reason: string };

/** H: the slash command that ends an interactive session. */
export interface ExitCommand {
    readonly command: string;
}

/** O: whether this process runs inside the harness, and which session it is. */
export interface HostResolver {
    /** The harness's name in `AgentRuntimeContext.agent` (Claude is `claude-code` there). */
    readonly agent: AgentRuntimeContext["agent"];
    /** The environment variable the harness sets to its own session id. */
    readonly sessionEnvKey: string;
    /**
     * The environment variable the harness sets to its own process id (Claude Code's `CLAUDE_PID`), or null. A worker of
     * another harness inherits it from its parent, so a reader trusts it only for this harness's own payload.
     */
    readonly pidEnvKey: string | null;
    /**
     * The environment variable the harness sets to the id of the tool call a shell command runs under (Codex's
     * `CODEX_TOOL_CALL_ID`), or null when it sets none. It names the call of THIS process only; it is never inherited
     * as a fact about another harness.
     */
    readonly toolUseEnvKey: string | null;
    /** The variable whose value is the host's own agent label (`AI_AGENT`), or null when the harness's label is not read. */
    readonly labelEnvKey: string | null;
    /** The variable that names the reasoning effort the session runs at (Claude's `CLAUDE_EFFORT`), or null. */
    readonly effortEnvKey: string | null;
    /**
     * Whether the session variable names the thread that runs THIS shell, a native subagent's own thread included
     * (Codex sets `CODEX_THREAD_ID` per executing thread), rather than the root session every child inherits. A bus
     * identity owned by one such thread refuses a shell of another (`src/agents/lib/thread-owner.ts`).
     */
    readonly sessionIsExecutingThread: boolean;
    /**
     * The variable that names the ROOT session a native subagent's thread belongs to, beside the thread's own session
     * variable (Codex's `CODEX_SESSION_ID`, codex-rs protocol shell_environment.rs), or null. When both are set and
     * differ, the shell runs in a subagent thread, so its thread is the caller's subagent id.
     */
    readonly rootSessionEnvKey: string | null;
    detects(env: NodeJS.ProcessEnv): boolean;
    resolve(env: NodeJS.ProcessEnv): Partial<AgentRuntimeContext>;
}

/** The process that holds the client end of a caller's loopback connection, as the kernel reports it. */
export interface PeerProcess {
    readonly pid: number;
    /** Process start, seconds since the epoch. */
    readonly startSec: number;
}

/**
 * How the MCP gateway names the session of a calling process of this harness from outside it: Claude by its session
 * registry, Codex by the one rollout it holds open. A harness whose process leaves no such trace says
 * `supported: false` with the reason. `registryDir` replaces the harness's own registry folder in a test. The reader
 * lives in the harness's reader files and loads on its first call (`deferredPeerSession`): it reads a registry or runs
 * `lsof`, which the hook path must not load.
 */
export type PeerSessionPart =
    | { readonly supported: true; sessionOf(process: PeerProcess, registryDir?: string): string | null }
    | { readonly supported: false; readonly reason: string };

/** N: how to recognise the harness in a process command line. */
export interface ProcessSignature {
    /**
     * Whether a process runs the harness's own CLI: `argv0` is the first word of the command, `name` its basename,
     * `command` the whole space-joined argv (`ps` output). Script installs started through an interpreter
     * (`bash ~/.local/bin/grok`) are matched by the caller through `identity.binary`.
     */
    runsCli(input: { argv0: string; name: string; command: string }): boolean;
    /** For an identified CLI, its index in the whitespace-split command, or null when the boundary is unknown. */
    cliEntryIndex(input: { argv0: string; name: string; command: string }): number | null;
    /**
     * The argv words that make the CLI run one scripted turn without its terminal UI (`claude -p`, `codex exec`): a
     * flag counts anywhere in the command, a subcommand only after the CLI's own word. The plugin's tab-owner check
     * reads them from `lib/Generated/harness-facts.ts`.
     */
    readonly headless: { readonly flags: readonly string[]; readonly subcommands: readonly string[] };
}

/** How a harness names the shell calls of a code-mode script (`HookFacts.scriptCalls`). */
export interface ScriptCallIds {
    /** The id prefix of a script's shell call, which the mods prove draws as a row before the hook relies on it. */
    readonly prefix: string;
    /** The id prefix of a call the model made itself, which has its row. */
    readonly rowPrefix: string;
    /** Whether the harness runs in code mode, read from its environment, which its hooks inherit. */
    codeModeOn(vars: Readonly<Record<string, string | undefined>>): boolean;
}

/**
 * I: what a hook, the hook config and the change log may assume about the harness that ran them. Plain data in its
 * own module per plugin (`plugins/<plugin>/harness-hooks.ts`), because the guard hook reads it through
 * `harness-hooks.ts`, a door that loads no driver.
 */
export interface HookFacts {
    /** Its diff-log entries are filled from its transcript (`extendFromTranscripts` reads the tool calls there). */
    readonly diffLogFromTranscript: boolean;
    /**
     * Its transcript's tool calls since an offset, whose inputs name the paths a Bash diff attributes
     * (`refreshMentions`): the very function its reader carries as `NativeSessionReader.readToolCalls`
     * (`readers/<harness>-tool-calls.ts`), here so a hook reads it without loading a reader.
     */
    readToolCalls(transcriptPath: string, fromOffset: number): ToolCallsRead;
    /**
     * Its sessions that worked at or after `since` (epoch ms), each with its working folder: the very function its
     * reader carries as `NativeSessionReader.activeSince` (`readers/<harness>-active.ts`), here so the diff hook asks
     * every harness which agent could have written a file while a command ran, without loading a reader.
     */
    activeSince(since: number): ActiveSessionsRead;
    /** The GenesisTools mods plugin runs inside it and draws the full diffs itself. */
    readonly modsDrawDiffs: boolean;
    /**
     * How it names the shell calls of a code-mode script, or null where it has no code mode. The mods draw a full diff
     * only under the call's own row. A script's call draws as a row of its own in Claude Code (a virtual tool call), but
     * a diff left to the mod in a session that never marked such rows showed nowhere (918 calls in 12 hours of the hook
     * log, 2026-11-24), so the hook leaves it to the mod only where the mod marked them (`MODS_SCRIPT_ROWS_VAR`, set
     * with the mod's session mark, so from the session's first script on). The diff hook's `callHasOwnRow` reads it, and
     * `scriptCallIdNotice` checks once a day that the ids still have this shape.
     */
    readonly scriptCalls: ScriptCallIds | null;
    /** Its model may come from `~/.claude/settings.json` when the transcript names none. */
    readonly settingsModel: boolean;
    /**
     * The model its session runs now: the very function its reader carries as `NativeSessionReader.currentModel`
     * (`readers/<harness>-model.ts`), here so a hook or the failure log reads it without loading a reader.
     */
    currentModel(transcriptPath: string): string | null;
    /**
     * The transcript of one of a session's subagents, from the session's transcript and the subagent's id. A Claude
     * subagent's hook names the MAIN session's `transcript_path` (code.claude.com/docs/en/hooks, SubagentStop), and
     * Claude keeps the subagent's own beside it (`<session>/subagents/agent-<id>.jsonl`), so its hook reads the
     * subagent's model, not the parent's. Null where the lead's path names no such file: a Codex subagent thread has
     * its own rollout, found by the thread id its shell carries, and no Grok subagent id was established.
     */
    subagentTranscript(sessionTranscript: string, subagentId: string): string | null;
    /** Its shell honours a bare zsh glob qualifier such as `(N)`, so the guard allows `zsh-glob-qualifier` there. */
    readonly honoursBareGlobQualifier: boolean;
    /**
     * Variables that its shell commands carry and a person's own shell does not, as `~/.zshenv` can test them to set
     * options for agents only. Empty when none is established.
     */
    readonly shellMarkers: readonly string[];
    /** It renders a hook message with ANSI colour and in full, so the diff hook shows its diffs there. */
    readonly rendersAnsiDiffs: boolean;
    /** Its change-log turn is the id of the prompt row that started it, so a blame line can show the prompt. */
    readonly turnIsPromptId: boolean;
    /** It runs the hook entries of Claude's `settings.json`, so a feature wired there reaches its sessions too. */
    readonly runsClaudeSettingsHooks: boolean;
    /**
     * Set when it fires a SubagentStart hook whose `additionalContext` reaches the new subagent. `readOnlyTypes` are its
     * built-in agent types that change no project file.
     */
    readonly subagentStart: { readonly readOnlyTypes: readonly string[] } | null;
    /**
     * The SessionStart reminder of how its agents talk to each other while they work (the plugin's
     * `agents-talk-hint.ts` prints it). `tool` names a `tools …` command (`toolCommand`, passed by the generator),
     * because a util names no command of its own.
     */
    agentsTalkHint(tool: (command: string) => string): string;
    /**
     * The SessionStart line may promise that every file the session modifies is tracked (`track-session-files.ts`).
     * Codex shell commands change files no edit hook sees, so only a harness whose edits all pass the hooks says it.
     */
    readonly promisesFileTracking: boolean;
    /** Its transcript marks a compaction with a boundary row, which the plugin's `area-rules.ts` reads. */
    readonly compactBoundaryRows: boolean;
    /**
     * Whether the transcript records a compaction at or after `sinceMs` (epoch ms), read from a bounded tail. True
     * when it cannot tell: the shell guard then explains a rule in full again, which costs context, never a fix.
     */
    compactedSince(transcriptPath: string, sinceMs: number): boolean;
    /**
     * A terminal the user opened without `tools <agent> run` is billed to the account logged in to the session's
     * home (`~/.codex-<name>`), so the account hook reads that home's login. Claude has no home binding.
     */
    readonly homeBindsAccount: boolean;
    /**
     * Its session pin records the auth mode (keychain or token) and the launch `--model` read from the launch env and
     * the process ancestors. The modes and the ancestor walk are Claude Code's; the others get neither, never a guess.
     */
    readonly launchAuthFromAncestor: boolean;
    /**
     * The session journals (pins, cmux records) predate the other harnesses, so a line without `provider` is this
     * harness's, and its own lines omit the field. Exactly one driver sets it (`gen-harness-plugin.ts` refuses
     * otherwise).
     */
    readonly journalOmitsProvider: boolean;
    /** How its hook payloads are spelled and which fields name what (`detectHarness`, `parseHookPayload`). */
    readonly payload: HookPayloadDialect;
}

/**
 * The dialect of one harness's hook payloads, as data: `src/agents/lib/hooks/payload.ts` reads every field and is the
 * only file that does (lint-rules `no-hook-payload-read`), so a harness that spells a field another way is an entry
 * here, never an `if` there.
 */
export interface HookPayloadDialect {
    /** The spelling of its field names: `hook_event_name` or `hookEventName`. */
    readonly spelling: "snake_case" | "camelCase";
    /** A transcript path only this harness writes (a Codex `rollout-`, a Grok `updates.jsonl`), or null. */
    readonly transcriptName: RegExp | null;
    /** It may send `transcript_path: null`, which no other harness does, so the null names it. */
    readonly nullTranscript: boolean;
    /**
     * The events on which a payload carries `model`: every event (Codex), or only these (Claude sends it on
     * SessionStart). A model field on another event names a harness that sends it everywhere.
     */
    readonly modelEvents: "every" | readonly string[];
    /** The field that names the turn (Claude `prompt_id`, Codex `turn_id`, Grok `promptId`), or null when its payloads carry none. */
    readonly turnIdField: string | null;
    /** The field that names the subagent that made the call (Claude `agent_id`), or null. */
    readonly subagentIdField: string | null;
}

/** Parts that wrap parsers and readers: a driver holds a loader, so reading the driver never loads them. */
export interface LazyPartContracts {
    parse: TranscriptParser;
}

/**
 * Parts that are small pure data or functions (argv builders, flag tables): a driver holds them directly, because
 * their callers are synchronous and a part this small costs nothing to import.
 */
export interface EagerPartContracts {
    launch: LaunchRecipe;
    transcript: TranscriptFacts;
    /** P: what a `tools <agent>` worker of the harness can do; the WorkerDriver that does it lives in the agent's tool. */
    worker: WorkerCapabilities;
    exit: ExitCommand;
    host: HostResolver;
    /** The session of a calling process, read from outside it (the MCP gateway's peer lookup). */
    peer: PeerSessionPart;
    process: ProcessSignature;
    /**
     * E: the turn state is read by synchronous callers (the dialog guard, `wait`, the live tail), so the reader is
     * held directly; it is pure over parsed records and imports no parser.
     */
    turnState: TurnStateReader;
    /**
     * The keys that answer the harness's question dialog in a terminal pane (`tools claude cmux send`, the inbox), or
     * `supported: false` with the reason a harness has none yet; its answers then go as typed text.
     */
    dialog: DialogKeyMap;
    /**
     * The keys that allow or deny a waiting tool call in the harness's permission and plan dialogs (M9 pending
     * approvals), or `supported: false` with the reason, so the phone shows such a call read only.
     */
    approval: ApprovalKeyMap;
    /** The harness's prompt in a terminal pane (`PromptPane`): a tool that quits the agent keeps a typed draft with it. */
    prompt: PromptPane;
    /**
     * C: synchronous, because `resolveTranscriptsWith` is; a driver holds a `deferredLocator` (`deferred.ts`) that loads
     * its finders on the first call, so the finders cost the hook path nothing.
     */
    locate: TranscriptLocator;
    /** I: the hook facts (`HookFacts`); the hook payload shape stays `HookPayload` in the agents tool. */
    hooks: HookFacts;
}

/** The parts whose contract is written here, by name: every part a driver has. */
export type HarnessPartContracts = LazyPartContracts & EagerPartContracts;
