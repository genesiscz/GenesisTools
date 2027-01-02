import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { AppFaceFlag } from "@genesiscz/utils/genesis-tools/capability/generated/app-surface";
import { SafeJSON } from "@genesiscz/utils/json";

/**
 * The GenesisTools commands the other modules under `src/utils` name: the agent bus, Claude sessions and terminals,
 * the browser router, macOS grants and the app build, git, search, source maps and speech. This file imports
 * no logger, commander or process helper.
 *
 * Every parameter goes into the line as given. A caller that quoted a value with `shellWord()` before passes the
 * quoted value, so each message stays what it was.
 */

/**
 * Plays a meeting's range, `from` and `to` as transcript clock text (`43:15`), on `track` when given, for a line that
 * offers it by hand.
 */
export function meetingsPlayRangeCommand(meeting: string, from: string, to: string, track?: string): string {
    return toolCommand("meetings", "play", meeting, "--at", from, "--to", to, ...(track ? ["--track", track] : []));
}

/** The agent bus tool itself, for a line that forbids every one of its commands. */
export function agentsCommand(): string {
    return toolCommand("agents");
}

/** Receives bus mail; with `poll`, one check for an agent's replies in a rendezvous session. */
export function agentsLoginCommand(poll?: { agentName: string; sessionFlag: string }): string {
    if (!poll) {
        return toolCommand("agents login");
    }

    return `${toolCommand("agents login")} --agent-name ${poll.agentName} --once ${poll.sessionFlag}`;
}

/** Sends a bus request and waits for its answer. */
export function agentsRequestCommand(): string {
    return toolCommand("agents request");
}

/** Sends a bus message to an agent (`to`) or as a reply to a message (`reply`). `body` goes in as given. */
export function agentsMessageCommand(options: {
    from: string;
    to?: string;
    reply?: string;
    body: string;
    sessionFlag: string;
}): string {
    const parts = [toolCommand("agents message"), `--from ${options.from}`];

    if (options.to !== undefined) {
        parts.push(`--to ${options.to}`);
    }

    if (options.reply !== undefined) {
        parts.push(`--reply ${options.reply}`);
    }

    parts.push(`--body ${options.body}`, options.sessionFlag);
    return parts.join(" ");
}

/** Lists Claude history, the listing that migrates the history index. */
export function claudeHistoryCommand(): string {
    return toolCommand("claude history");
}

/** Rebuilds the history index of one agent tool (`claude`, `codex`, `grok`), which completes its identity migration. */
export function historyIndexCommand(toolName: string): string {
    return toolCommand(`${toolName} history index`);
}

/** Mints a link that scrolls a live Claude session to a decision or a text. */
export function claudeCmuxFindLinkCommand(): string {
    return `${toolCommand("claude cmux find")} --link`;
}

/** Triage and the rescue recipe for a cmux that does not answer. */
export function cmuxDoctorCommand(): string {
    return toolCommand("cmux doctor");
}

/** Attaches to a tmux session on the default socket. */
export function tmuxSessionAttachCommand(session: string): string {
    return `${toolCommand("tmux session attach")} ${session}`;
}

/** Sets the host the browser router's links use. */
export function browserRouterLinkHostCommand(host = "<host>"): string {
    return `${toolCommand("browser-router link-host")} ${host}`;
}

/** Lists the browser router's presets and which ones this Mac routes. */
export function browserRouterPresetsCommand(): string {
    return toolCommand("browser-router presets");
}

/** Opens a message in Mail. */
export function macosMailOpenCommand(): string {
    return toolCommand("macos mail open");
}

/** Plays a recorded meeting's audio from a moment. */
export function meetingsPlayCommand(): string {
    return toolCommand("meetings play");
}

/** Lists the people the meetings know; a search text or `--json` follows it. */
export function meetingsPeopleCommand(): string {
    return toolCommand("meetings people");
}

/** Sets one key of the meetings config; the key and its value follow it. */
export function meetingsConfigSetCommand(): string {
    return toolCommand("meetings config set");
}

/** Lists the power rules, every gate and the problems found in the config. */
export function macosBatteryRulesCommand(): string {
    return toolCommand("macos battery rules");
}

/** Shows what macOS granted for Calendar access. */
export function macosCalendarDoctorCommand(): string {
    return toolCommand("macos calendar doctor");
}

/** Opens a System Settings privacy pane and reveals GenesisTools.app in Finder. */
export function macosPermissionsOpenCommand(pane: string): string {
    return `${toolCommand("macos permissions open")} --pane ${pane}`;
}

/** Builds and installs GenesisTools.app. */
export function macosPermissionsBuildCommand(part?: string | null): string {
    return `${toolCommand("macos permissions build")}${part ? ` --add-part ${part}` : ""}`;
}

/** Asks macOS for the notification grant of GenesisTools.app. */
export function notifyAuthorizeCommand(): string {
    return toolCommand("notify authorize");
}

/** Sets the APNs team id, key id and key file the phone channel signs its pushes with. */
export function notifyPhoneApnsCommand(): string {
    return toolCommand("notify phone apns");
}

/** Writes the repository's git config, where the main PR branch is declared. */
export function gitConfigInitCommand(): string {
    return toolCommand("git config init");
}

/** Saves and proves a worktree's commits, changes and untracked files; a backup README names it as its writer. */
export function gitWorktreeBackupCommand(): string {
    return toolCommand("git worktree backup");
}

/** Converts a brute-force vector index to sqlite-vec. */
export function indexerMigrateVecCommand(): string {
    return toolCommand("indexer migrate-vec");
}

/** Prints every env value a deployed bundle inlines. */
export function tsSourcemapsEnvCommand(): string {
    return toolCommand("ts sourcemaps env");
}

/** Speaks a text. */
export function sayCommand(): string {
    return toolCommand("say");
}

/** Speaks a text with an ElevenLabs voice. */
export function sayElevenLabsVoiceCommand(): string {
    return `${toolCommand("say")} <text> --provider elevenlabs --voice <voice_id>`;
}

/** Starts this tool's own Appium server on one simulator's port. */
export function mobileAppiumStartCommand(udid: string): string {
    return toolCommand("mobile appium start", "--udid", udid);
}

/** Builds the project's iOS app and installs it on a simulator. */
export function mobileBuildCommand(): string {
    return toolCommand("mobile build");
}

/** Lists a mobile project's screens and their deep links. */
export function mobileRoutesCommand(): string {
    return toolCommand("mobile routes");
}

/** Explicitly installs the pinned offline music asset and its license. */
export function musicSoundfontInstallCommand(): string {
    return toolCommand("music soundfont install");
}

/** Explicitly installs the pinned drum sample sets: the default ones, or one set by name. */
export function musicSamplesInstallCommand(set?: string): string {
    return toolCommand(set === undefined ? "music samples install" : `music samples install ${set}`);
}

export function macosPermissionsCommand(): string {
    return toolCommand("macos permissions");
}

/**
 * A notification click checks the requested window when the person clicks it. It never builds a missing part: the
 * service that runs it may have a terminal, but the click has none and is killed after 30 s.
 */
export function windowsOpenCommand({ window, args }: { window: AppFaceFlag; args: readonly string[] }): string {
    const json = SafeJSON.stringify({ window, args, fix: "skip" }, { strict: true });
    return toolCommand("genesis-tools action windows.open", "--json", json);
}

/** Opens a posted request; `--` ends the options, so an id such as `--help` stays the id. */
export function genesisToolsRequestOpenCommand(id: string): string {
    if (!/^[a-zA-Z0-9:._-]{1,500}$/.test(id)) {
        throw new Error("Invalid request id");
    }
    return toolCommand("genesis-tools request open", "--", id);
}

/** Opens one window that lists every waiting request: the click on a banner that stands for several. */
export function genesisToolsWaitingRequestsCommand(): string {
    return toolCommand("genesis-tools request waiting");
}

/** CLI equivalents for the recorder REPL methods. These literal paths are checked against the command tree. */
export const recorderCommands = {
    status: toolCommand("recorder status"),
    listLive: toolCommand("recorder list", "--live", "--json"),
    serve: toolCommand("recorder serve"),
    startFrames: toolCommand("recorder start", "--frames", "--exclude-window-ids"),
};

/** Cuts the person out of every frame of a clip, for a text or a layer behind them. */
export function clipsMatteCommand(movie: string): string {
    return `${toolCommand("clips scan --matte")} ${movie}`;
}

/** Shows the voice models that have to be loaded first, and loads one after a yes. */
export function clipsVoiceModelCommand(): string {
    return toolCommand("clips studio voice-model");
}

/** The voices that were learned from a recording. */
export function voiceListCommand(): string {
    return toolCommand("say voice list");
}

/** Speaks a text with a saved voice. */
export function sayVoiceCommand(voice: string): string {
    return `${toolCommand("say --voice", voice)} <text>`;
}

/** Copies an exact voice to a rented GPU. */
export function sayVoiceCopyCommand(): string {
    return `${toolCommand("say voice copy")} <voice> --to gpu --name <name>`;
}

/** The cues that a text for a voice may hold, and which of them one voice performs. */
export function voiceSyntaxCommand(): string {
    return toolCommand("say syntax");
}

export function voiceForgetCommand(id: string): string {
    return toolCommand("say", "voice", "forget", id, "--yes");
}

export function voicePartCommand(action: "load" | "remove", part: string): string {
    return toolCommand("say", "voice", "models", `--${action}`, part, "--yes");
}
