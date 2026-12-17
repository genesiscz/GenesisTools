/**
 * Interactive shells by program name. Four private lists of these existed (the cmux command capture, the in-place
 * restore, the session close liveness check, the tmux snapshot) and each knew a different subset, so `dash` was a
 * shell to one and a command to another.
 */
const SHELL_PROGRAMS: ReadonlySet<string> = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "nu"]);

/** The program a command line or process name runs: the base name of its first word, without a login shell's `-`. */
export function programName(command: string): string {
    const first = command.trim().split(/\s+/, 1)[0] ?? "";
    return (first.split(/[/\\]/).pop() ?? first).replace(/^-/, "");
}

/**
 * True when the command line or process name is an interactive shell (`zsh`, `-zsh`, `/bin/bash -l`).
 * `orLogin` also accepts `login`, the root process macOS Terminal-style launchers put in front of the shell.
 */
export function isShellProgram(command: string, options: { orLogin?: boolean } = {}): boolean {
    const name = programName(command);
    return SHELL_PROGRAMS.has(name) || (options.orLogin === true && name === "login");
}

/** Long options that take the next word as their value: bash `--rcfile <file>` and `--init-file <file>`, fish `--init-command <line>`. */
const LONG_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["--rcfile", "--init-file", "--init-command"]);
/** Long options that run one command line and end, like `-c`: fish `--command`, nu `--commands`. */
const LONG_COMMAND_OPTIONS: ReadonlySet<string> = new Set(["--command", "--commands"]);

/**
 * True when the command line is a shell that waits at its own prompt (`-zsh`, `/bin/zsh`, `zsh -l`, `bash --login -i`),
 * so it stays when the command it runs ends. False for a shell that runs one `-c` line or a script and then ends
 * (`zsh -ic 'exec claude'`, `bash /path/to/tools claude`), and for any other program. {@link isShellProgram} reads the
 * name only, so it calls both kinds a shell. It reads `ps -o command=` text, split at spaces: every option comes before
 * the first operand, so an operand with spaces in it does not change the answer.
 */
export function isInteractiveShellCommand(command: string): boolean {
    const words = command.trim().split(/\s+/);

    if (!isShellProgram(words[0] ?? "")) {
        return false;
    }

    // `-s` reads the commands from stdin: a word after the options is a positional parameter then, not a script.
    let readsStdin = false;

    for (let index = 1; index < words.length; index++) {
        const word = words[index];

        // `--` or `-` ends the options: a word after it is a script, or a parameter under `-s`.
        if (word === "--" || word === "-") {
            return readsStdin || index === words.length - 1;
        }

        if (word.startsWith("--")) {
            const name = word.split("=", 1)[0];

            if (LONG_COMMAND_OPTIONS.has(name)) {
                return false;
            }

            if (LONG_OPTIONS_WITH_VALUE.has(name) && !word.includes("=")) {
                index++;
            }

            continue;
        }

        if (/^[-+][A-Za-z]+$/.test(word)) {
            // `-c` alone or in a cluster (`-lic`): the shell runs that one line, then ends.
            if (word.startsWith("-") && word.includes("c")) {
                return false;
            }

            if (word.startsWith("-") && word.includes("s")) {
                readsStdin = true;
            }

            // `-o <option>`, `+o <option>` and bash's `-O <option>` take the next word.
            if (/[oO]$/.test(word)) {
                index++;
            }

            continue;
        }

        // The first word that is no option is a script the shell runs, then it ends; under `-s` it is a parameter.
        return readsStdin;
    }

    return true;
}
