import { existsSync } from "node:fs";
import { shellQuote, shellWord } from "@genesiscz/utils/shell/quote";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";

// Loaded by the hook of every shell call, so it imports neither the config nor the modes of the pool.

const inPool = (...parts: string[]): string => genesisToolsDir("pool", ...parts);
/** The folder of the shims. */
export const binDir = (): string => inPool("bin");

/** One line of sh that puts the shims first, once. */
export function pathLine(dir: string): string {
    const quoted = shellQuote(dir);
    return `case ":$PATH:" in :${quoted}:*) ;; *) PATH=${quoted}:"$PATH"; export PATH ;; esac`;
}

/** `tools pool install` leaves it. A trial writes the shims too, and no other session may meet them then. */
export const installedFile = (): string => inPool("installed");
const areShimsThere = (): boolean => existsSync(inPool("bin", "bun")) && existsSync(inPool("front.js"));
const hasTrial = (session: string): boolean => /^[\w-]+$/.test(session) && existsSync(inPool("trial", session));
/** The rule of a shim: the `off` file, and the trial of this session. */
const isOnFor = (session: string): boolean => !existsSync(inPool("off")) || hasTrial(session);

/**
 * The line for the variable file of a Claude Code session (`CLAUDE_ENV_FILE`), or null while the pool is not installed.
 * Claude Code runs a command as `.zshenv`, then its snapshot of the shell, whose PATH is that of the program that
 * started the session, then this file. So the block in the shell files alone never reaches it. The shims themselves
 * ask whether the pool is on.
 */
export const sessionPathLine = (session: string): string | null =>
    areShimsThere() && (existsSync(installedFile()) || hasTrial(session)) ? pathLine(binDir()) : null;

/** The first line of a changed command. Short, because a person can see it. */
const firstLine = (): string => `PATH=${shellWord(binDir())}:"$PATH"\n`;

/**
 * The command for a session that started before the pool was there, or null when it needs no change. Only while the
 * pool is on for this session.
 */
export function commandWithShims(command: string, session: string): string | null {
    const line = firstLine();
    return command.trim() !== "" && !command.startsWith(line) && areShimsThere() && isOnFor(session)
        ? `${line}${command}`
        : null;
}

/** The command as the agent wrote it: what the other hooks read after the change. */
export function withoutShims(command: string): string {
    const line = firstLine();
    return command.startsWith(line) ? command.slice(line.length) : command;
}
