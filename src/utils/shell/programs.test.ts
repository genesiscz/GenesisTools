import { describe, expect, test } from "bun:test";
import { isInteractiveShellCommand, isShellProgram, programName } from "./programs";

describe("isShellProgram", () => {
    test("a shell by name, path or login form is a shell; login only when asked", () => {
        expect(isShellProgram("-zsh")).toBe(true);
        expect(isShellProgram("/bin/bash -l")).toBe(true);
        expect(isShellProgram("dash")).toBe(true);
        expect(isShellProgram("/usr/bin/login -pf me")).toBe(false);
        expect(isShellProgram("/usr/bin/login -pf me", { orLogin: true })).toBe(true);
    });

    test("Windows and mixed path separators preserve shell and login detection", () => {
        expect(programName(String.raw`C:\bin\bash -l`)).toBe("bash");
        expect(isShellProgram(String.raw`C:\bin\bash -l`)).toBe(true);
        expect(isShellProgram(String.raw`C:\bin/zsh -l`)).toBe(true);
        expect(isShellProgram(String.raw`C:\bin\login -pf alice`)).toBe(false);
        expect(isShellProgram(String.raw`C:\bin\login -pf alice`, { orLogin: true })).toBe(true);
        expect(isShellProgram(String.raw`C:\bin\codex resume fixture`)).toBe(false);
    });

    test("an agent or a command is not a shell, even when it names one in its arguments", () => {
        expect(isShellProgram("claude --resume x")).toBe(false);
        expect(isShellProgram("tmux new -s work zsh")).toBe(false);
        expect(programName("/opt/homebrew/bin/grok -r id")).toBe("grok");
    });
});

describe("isInteractiveShellCommand", () => {
    test("a shell at its own prompt stays: a login shell, a bare path, options only", () => {
        for (const command of [
            "-zsh",
            "-/bin/zsh",
            "/bin/zsh",
            "zsh -l",
            "bash --login -i",
            "bash -o vi",
            "bash --rcfile /tmp/rc",
            // `-s` reads stdin: the words after the options are positional parameters, not a script.
            "bash -is -- fixture",
            "bash -s fixture",
        ]) {
            expect({ command, stays: isInteractiveShellCommand(command) }).toEqual({ command, stays: true });
        }
    });

    test("a shell that runs a -c line or a script ends with it, though its name says shell", () => {
        for (const command of [
            "/bin/zsh -ic exec ccc '--resume' 'fixture'",
            "zsh -c tools claude run work",
            "/bin/zsh -lic claude --resume fixture",
            "bash /Users/alice/bin/tools claude run work",
            "bash --rcfile /tmp/rc /Users/alice/bin/script.sh",
            "bash -o vi script.sh",
            "sh -- script.sh",
            "bash -- script.sh",
            "fish --command=ls",
        ]) {
            expect({ command, byName: isShellProgram(command), stays: isInteractiveShellCommand(command) }).toEqual({
                command,
                byName: true,
                stays: false,
            });
        }
    });

    test("a program that is no shell never counts", () => {
        expect(isInteractiveShellCommand("claude --resume fixture")).toBe(false);
        expect(isInteractiveShellCommand("/usr/bin/login -flp alice /bin/zsh")).toBe(false);
    });
});
