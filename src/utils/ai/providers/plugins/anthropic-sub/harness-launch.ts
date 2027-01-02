import type { LaunchRecipe } from "@genesiscz/utils/harness/parts";

/** How a claude session resumes, and the flags a resume carries over, read from `claude --help` (claude 2.1, 2026-10-15). */
export const claudeLaunch: LaunchRecipe = {
    resumeArgv: (sessionId, options) =>
        options.account
            ? ["tools", "claude", "start", options.account, "--", "--resume", sessionId]
            : ["claude", "--resume", sessionId],
    resumeSyntax: { flags: ["--resume"], subcommand: false, render: (sessionId) => `--resume ${sessionId}` },
    // `tools claude run` asks for the account in the terminal when none is given.
    startArgv: ({ account, prompt }) => [
        ...(account ? ["tools", "claude", "run", account] : ["tools", "claude", "run"]),
        ...(prompt === undefined ? [] : ["--", prompt]),
    ],
    startPinsAccount: true,
    cmuxOpenSession: true,
    // `tools claude run` asks to switch accounts when the account is nearly out of quota (`offerAccountSwitch`), and
    // its account picker follows a yes.
    quitQuestion: {
        // An open question has the mark ◆. Answered (◇) or cancelled (■) it keeps its text on the screen.
        shows: /◆\s+(?:Do you want to switch to another account\?[^\n]*\n[^\n]*Yes \/ [●○] No|Launch Claude Code as which account\?)/,
        decline: "escape",
    },
    // Claude Code 2.1.355, seen 2026-12-30: `/exit` with a background shell or subagent opens a menu ("Exit and stop
    // tasks", "Move to background and exit", "Stay") with the cursor on the first option.
    exitQuestion: {
        shows: /❯ 1\. Exit and stop tasks/,
        accept: "enter",
        decline: "escape",
        items: (screen) => {
            const listed = screen.split("The following will stop when you exit:").at(-1)?.split("❯ 1.")[0] ?? "";
            return listed.split("\n").flatMap((line) => /^\s+(\S[^·]* · .+?)\s*$/.exec(line)?.[1] ?? []);
        },
    },

    resumeFlags: {
        "--add-dir": "value",
        "--agent": "value",
        "--agents": "value",
        "--allow-dangerously-skip-permissions": "none",
        "--allowedTools": "value",
        "--allowed-tools": "value",
        "--append-system-prompt": "value",
        "--autocompact": "value",
        "--bare": "none",
        "--betas": "value",
        "--brief": "none",
        "--chrome": "none",
        "--dangerously-skip-permissions": "none",
        "-d": "optional",
        "--debug": "optional",
        "--debug-file": "value",
        "--disable-slash-commands": "none",
        "--disallowedTools": "value",
        "--disallowed-tools": "value",
        "--effort": "value",
        "--ide": "none",
        "--mcp-config": "value",
        "--no-chrome": "none",
        "--permission-mode": "value",
        "--plugin-dir": "value",
        "--restricted": "none",
        "--safe-mode": "none",
        "--setting-sources": "value",
        "--settings": "value",
        "--strict-mcp-config": "none",
        "--system-prompt": "value",
        "--tools": "value",
    },
};
