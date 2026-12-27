import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";

import { scanShell } from "../scan";
import { stderrDiscardedThenCounted } from "./devnull";
import { detectShellViolations, renderViolation, type ShellViolation } from "./index";

// Ported from the deleted exitCodeGuard.test.ts (e98cae4), whole registry, ids
// mapped: devnull-count:block → stderr-discarded-then-counted:block,
// both rules later softened: the count is a warn since 2026-12-27, and the read rule is gone.

function tags(command: string): string[] {
    return detectShellViolations(command).map((v) => `${v.ruleId}:${v.severity}`);
}

function warned(command: string): string[] {
    return detectShellViolations(command)
        .filter((v) => v.severity === "warn")
        .map((v) => v.ruleId);
}

function contexts(command: string): string[] {
    return detectShellViolations(command)
        .filter((v) => v.severity === "context")
        .map((v) => v.ruleId);
}

function violation(command: string, ruleId: string): ShellViolation | undefined {
    return detectShellViolations(command).find((v) => v.ruleId === ruleId);
}

const COUNT = "stderr-discarded-then-counted";

// The ids that fire with the command run in `cwd`.
function tagsIn(cwd: string, command: string): string[] {
    return detectShellViolations(command, undefined, { cwd }).map((v) => `${v.ruleId}:${v.severity}`);
}

// The corrected command, scanned again, must not trip the rule that offered it.
function expectSuggestionClean(command: string, ruleId: string): string {
    const suggestion = violation(command, ruleId)?.suggestion;

    expect(suggestion).toBeDefined();
    expect(detectShellViolations(suggestion as string).map((v) => v.ruleId)).not.toContain(ruleId);
    return suggestion as string;
}

// ---------------------------------------------------------------------------
// stderr-discarded-then-counted: `2>/dev/null` then a count
// ---------------------------------------------------------------------------

describe("stderr-discarded-then-counted: warns", () => {
    it("the canonical shape", () => {
        expect(tags("ls ~/Downloads/*.har 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(violation("ls x 2>/dev/null | wc -l", COUNT)?.matched).toBe("ls x 2>/dev/null | wc -l");
    });

    it("with a space after 2>", () => {
        expect(warned("ls x 2> /dev/null | wc -l")).toEqual([COUNT]);
    });

    it("wc -c and wc -w and bare wc", () => {
        expect(warned("cmd 2>/dev/null | wc -c")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | wc -w")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | wc")).toEqual([COUNT]);
    });

    it("when wc is not the next element, and the read rule stays quiet on that pipeline", () => {
        expect(tags("rg -l x src 2>/dev/null | rg -v node_modules | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("git status --short 2>/dev/null | wc -l | tr -d ' '")).toEqual([`${COUNT}:warn`]);
        expect(tags("rg -n 'poll' log 2>/dev/null | awk -F',' '{print $2}' | sort -u | wc -l")).toEqual([
            `${COUNT}:warn`,
        ]);
    });

    it("when the redirect is on a middle element", () => {
        expect(warned("ls | grep x 2>/dev/null | wc -l")).toEqual([COUNT]);
    });

    it("grep -c, rg -c, rg --count and rg --count-matches", () => {
        expect(warned("cmd 2>/dev/null | grep -c pending")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | grep -ic pending")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | rg -c foo")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | rg --count foo")).toEqual([COUNT]);
        expect(warned("cmd 2>/dev/null | rg --count-matches foo")).toEqual([COUNT]);
    });

    it("inside a command substitution in double quotes", () => {
        expect(warned("echo \"unpushed: $(git log @{u}..HEAD 2>/dev/null | wc -l | tr -d ' ')\"")).toEqual([COUNT]);
    });

    it("inside an unquoted command substitution", () => {
        expect(warned("n=$(find . -name '*.jsonl' 2>/dev/null | wc -l); echo $n")).toEqual([COUNT]);
    });

    it("inside a function body and a loop", () => {
        const command = `chk() { c=$(git grep -l -F -- "$2" HEAD -- "$1" 2>/dev/null | grep -v 'package.json$' | wc -l | tr -d ' '); printf '%s\\n' "$c"; }
for p in a b; do n=$(rg -l --no-messages "x" "$p" 2>/dev/null | rg -v '\\.md$' | wc -l | tr -d ' '); echo "$p -> $n"; done`;

        expect(warned(command)).toEqual([COUNT]);
    });

    it("inside a test expression in an until loop", () => {
        expect(
            warned('until [ "$(ps -p 1,2 -o pid= 2>/dev/null | wc -l | tr -d \' \')" = "0" ]; do sleep 2; done')
        ).toEqual([COUNT]);
    });

    it("inside a bash heredoc", () => {
        expect(warned("bash <<'B'\nls x 2>/dev/null | wc -l\nB")).toEqual([COUNT]);
    });

    it("points at the statement and drops the redirect in the suggestion", () => {
        const command = "cd x; ls ~/Downloads/*.har 2>/dev/null | wc -l";
        const v = violation(command, COUNT);

        expect(v?.index).toBe(command.indexOf("ls ~"));
        expect(v?.matched).toBe("ls ~/Downloads/*.har 2>/dev/null | wc -l");
        expect(v?.suggestion).toBe("cd x; ls ~/Downloads/*.har | wc -l");
    });
});

describe("stderr-discarded-then-counted: the corrected command drops every counted redirect", () => {
    it("two statements: both redirects go, and the result passes the rule", () => {
        const command = "ls a 2>/dev/null | wc -l; ls b 2>/dev/null | wc -l";

        expect(expectSuggestionClean(command, COUNT)).toBe("ls a | wc -l; ls b | wc -l");
    });

    it("a statement and a substitution", () => {
        const command = 'fd -t f . "$a" 2>/dev/null | wc -l; echo "n=$(fd -t f . "$b" 2>/dev/null | wc -l)"';

        expect(expectSuggestionClean(command, COUNT)).toBe(
            'fd -t f . "$a" | wc -l; echo "n=$(fd -t f . "$b" | wc -l)"'
        );
    });

    it("reports the hit with the lowest offset, wherever its unit sits", () => {
        const command = 'echo "n=$(ls a 2>/dev/null | wc -l)"; ls b 2>/dev/null | wc -l';
        const v = violation(command, COUNT);

        expect(v?.index).toBe(command.indexOf("ls a"));
        expect(v?.matched).toBe("ls a 2>/dev/null | wc -l");
        expect(v?.suggestion).toBe('echo "n=$(ls a | wc -l)"; ls b | wc -l');
    });

    it("cuts a token reached through the outer unit and through the shell body once", () => {
        expect(expectSuggestionClean('bash -c "$(ls a 2>/dev/null | wc -l)"', COUNT)).toBe('bash -c "$(ls a | wc -l)"');
    });

    it("inside a zsh -c body and a loop", () => {
        const command =
            "zsh -c 'ls a 2>/dev/null | wc -l; echo hi'; for p in a b; do find \"$p\" 2>/dev/null | wc -l; done";

        expect(expectSuggestionClean(command, COUNT)).toBe(
            "zsh -c 'ls a | wc -l; echo hi'; for p in a b; do find \"$p\" | wc -l; done"
        );
    });

    it("every logged multi-hit shape replays clean", () => {
        const commands = [
            "ls a 2>/dev/null | wc -l\nls b 2> /dev/null | grep -c x\nn=$(find c 2>/dev/null | wc -l)",
            "lsof -p 2108 2>/dev/null | wc -l; lsof -p 2108 2>/dev/null | awk '{print $5}' | sort | uniq -c | wc -l",
            'for id in a b; do t=$(fd -t f "^$id.jsonl$" ~/x 2>/dev/null | wc -l); echo "$(fd -H . ~/y 2>/dev/null | wc -l)"; done',
            "cmd 2>/dev/null 2>/dev/null | wc -l",
        ];

        for (const command of commands) {
            expectSuggestionClean(command, COUNT);
        }
    });
});

describe("stderr-discarded-then-counted: does not fire", () => {
    it("when nothing counts the output", () => {
        expect(tags("ls x 2>/dev/null")).toEqual([]);
        expect(tags("ls x 2>/dev/null || echo none")).toEqual([]);
        expect(tags("ls x 2>/dev/null; wc -l other.txt")).toEqual([]);
        expect(tags("ls x 2>/dev/null && wc -l other.txt")).toEqual([]);
    });

    it("when the redirect is on the last element", () => {
        expect(tags("ls | wc -l 2>/dev/null")).toEqual([]);
        expect(tags("ls | grep x 2>/dev/null")).toEqual([]);
    });

    it("when stdout is what goes to /dev/null", () => {
        expect(tags("cmd >/dev/null 2>&1 | wc -l")).toEqual([]);
        expect(tags("cmd &>/dev/null | wc -l")).toEqual([]);
        expect(tags("cmd 2>&1 >/dev/null | wc -l")).toEqual([]);
    });

    it("when stderr is kept (2>&1)", () => {
        expect(tags("ls x 2>&1 | wc -l")).toEqual([]);
    });

    it("when stderr goes to a file that can be read", () => {
        expect(tags("ls x 2>/tmp/err | wc -l; cat /tmp/err")).toEqual([]);
    });

    it("when the count flag is uppercase -C (context) or a long option that is not --count", () => {
        expect(warned("cmd 2>/dev/null | rg -C 3 foo")).toEqual([]);
        expect(warned("cmd 2>/dev/null | rg --color=never foo")).toEqual([]);
        expect(contexts("cmd 2>/dev/null | rg -C 3 foo")).toEqual([]);
    });

    it("when the shape is only text", () => {
        expect(tags("echo 'ls x 2>/dev/null | wc -l'")).toEqual([]);
        expect(tags('echo "ls x 2>/dev/null | wc -l"')).toEqual([]);
        expect(tags("# ls x 2>/dev/null | wc -l\nls")).toEqual([]);
        expect(tags("cat <<'EOF'\nls x 2>/dev/null | wc -l\nEOF")).toEqual([]);
        expect(tags("git commit -m 'drop the 2>/dev/null | wc -l probe'")).toEqual([]);
    });

    it("when /dev/null is a positional argument, not a redirect", () => {
        expect(tags("rg -n '' /dev/null | wc -l")).toEqual([]);
        expect(tags("diff /dev/null x | wc -l")).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// stderr-discarded-then-counted, a covered path: a sibling shows the same path's error
// ---------------------------------------------------------------------------

describe("stderr-discarded-then-counted, a covered path: quiet", () => {
    it("find with the same start point listed with 2>&1", () => {
        expect(tags('find /x -type l 2>&1 | head -20; echo "n=$(find /x -type l 2>/dev/null | wc -l)"')).toEqual([]);
    });

    it("fd whose search path an ls in the same call prints", () => {
        expect(tags("ls ~/.grok 2>&1 | head; fd -t f events.jsonl ~/.grok 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a quoted operand compares with its quotes stripped", () => {
        expect(tags('ls -lO "$Q" "$Q/BT_backup" 2>&1; ls $Q/BT_backup 2>/dev/null | wc -l')).toEqual([]);
        expect(tags("ls -la '/a b/c' | head; find \"/a b/c\" -type f 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a parent or a child at a / boundary names the path", () => {
        expect(tags('ls -laO "$L" | head -20; ls "$L/Archive" 2>/dev/null | wc -l')).toEqual([]);
        expect(tags("ls ~/x/Archive/2026 2>&1 | head; ls ~/x/Archive 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls /tmp/a/ | head; ls /tmp/a 2>/dev/null | wc -l")).toEqual([]);
    });

    it("every hit and every operand covered", () => {
        expect(
            tags('ls -lO "$Q" 2>&1; ls "$Q/a" 2>/dev/null | wc -l; find "$Q/b" -type f 2>/dev/null | wc -l')
        ).toEqual([]);
        expect(tags("du -sh ~/a ~/b; ls ~/a ~/b 2>/dev/null | wc -l")).toEqual([]);
    });

    it("flag values are not operands, on either side", () => {
        expect(tags("du -sh ~/x; du -d 1 ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls -la ~/x; stat -f '%z' ~/x/a 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls /x; find -L /x -type l 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("rg -n -g '*.ts' foo ~/x | head; find ~/x -name '*.ts' 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("grep -rn -e foo ~/x | head; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a sibling whose stdout is discarded still shows its stderr", () => {
        expect(tags("ls ~/x 2>&1 >/dev/null; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls ~/x >/dev/null; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });
});

describe("stderr-discarded-then-counted, a covered path: the warn stays", () => {
    it("with no sibling at all", () => {
        expect(tags("ls ~/Downloads/*.har 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("for a producer that is not ls, du, stat, find or fd", () => {
        expect(tags('git -C "$w" log -1 2>/dev/null; git -C "$w" status 2>/dev/null | wc -l')).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags("ls src | head; rg -l foo src 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls db; sqlite3 db/x.db 'select 1' 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls ~/x; bunx tsgo -p ~/x 2>/dev/null | rg -c y")).toEqual([`${COUNT}:warn`]);
    });

    it("when the sibling discards fd 2", () => {
        for (const discard of ["2>/dev/null", "&>/dev/null", ">/dev/null 2>&1", "2>&-", "2>>/dev/null", "2>/tmp/err"]) {
            expect(tags(`ls ~/x ${discard}; ls ~/x 2>/dev/null | wc -l`)).toContain(`${COUNT}:warn`);
        }
    });

    it("when a compound command around the sibling discards fd 2", () => {
        expect(tags("for d in a; do ls ~/x; done 2>/dev/null; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("{ ls ~/x; } 2>/dev/null; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("when the sibling is not a listing command", () => {
        expect(tags("cat ~/x/a; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("echo ~/x; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("test -d ~/x && ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("cd ~/x && ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("when one hit or one operand is not covered", () => {
        const command = "ls ~/a 2>&1 | head; ls ~/a 2>/dev/null | wc -l; ls ~/b 2>/dev/null | wc -l";

        expect(tags(command)).toEqual([`${COUNT}:warn`]);
        expect(violation(command, COUNT)?.suggestion).toBe("ls ~/a 2>&1 | head; ls ~/a | wc -l; ls ~/b | wc -l");
        expect(tags("ls ~/a | head; ls ~/a ~/b 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("when the match is not at a / boundary", () => {
        expect(tags("ls ~/ab 2>&1 | head; ls ~/a 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("when the producer's flag, primary or value can fail, which a sibling listing never shows", () => {
        expect(tags("ls src; find src -not-a-primary 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls src; find src -newer stamp 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls src; ls --colr src 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls src; find src -type f 2>/dev/null | wc -l")).toEqual([]);
    });

    it("unless the sibling runs the same command with the same arguments, which shows that failure too", () => {
        const same = "fd -t f --changed-within 2023-01-01 . ~/x -H";

        expect(tags(`${same} 2>&1 | head -8; ${same} 2>/dev/null | wc -l`)).toEqual([]);
        expect(tags("find src -newer stamp 2>&1 | head; find src -newer stamp 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("find src -newer stamp 2>&1 | head; find src -newer other 2>/dev/null | wc -l")).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags(`fd -t f . ~/x -H 2>&1 | head -8; ${same} 2>/dev/null | wc -l`)).toEqual([`${COUNT}:warn`]);
    });

    it("when a relative path is read in another folder than the sibling's, or one the guard cannot place", () => {
        expect(tags("ls src; cd other; find src -type f 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tagsIn("/repo", "ls src; cd other; find src -type f 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tagsIn("/repo", "ls src; cd $D; find src -type f 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        // The same folder after the cd, and an absolute path from any folder, still cover.
        expect(tagsIn("/repo", "cd other; ls src; find src -type f 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls /x; cd other; find /x -type f 2>/dev/null | wc -l")).toEqual([]);
    });

    it(". / ~ and $HOME match only themselves, never as a parent", () => {
        expect(tags("ls ~ 2>&1 | head; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls . | head; ls src 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls / | head; find /x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls $HOME | head; ls $HOME/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls src/a | head; ls . 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls . | head; ls . 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls ~/ | head; ls ~ 2>/dev/null | wc -l")).toEqual([]);
    });

    it("when the producer names no path: fd and find search the folder they run in", () => {
        expect(tags("ls . | head; fd -t f foo 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls . | head; ls 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("when the only match is the pattern of a search, not its path", () => {
        expect(tags("rg -n ~/x src | head; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("fd ~/x src | head; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });
});

describe("stderr-discarded-then-counted, a covered path: a sibling that may not run covers nothing", () => {
    it("after && or ||, including the advised test for the path", () => {
        expect(tags("[ -d ./nope ] && ls ./nope | head; find ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("false && ls ~/x; find ~/x -type f 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("find ~/x 2>/dev/null | wc -l || ls ~/x")).toEqual([`${COUNT}:warn`]);
        expect(tags("[ -d ~/x ] && { ls ~/x; }; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("[ -d ~/x ] && out=$(ls ~/x); find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("in a function body", () => {
        expect(tags("f() { ls ~/x; }; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("function f { ls ~/x; }; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("in an if or case branch, or a loop body", () => {
        expect(tags("if [ -d ~/x ]; then ls ~/x; fi; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("if [ -d ~/y ]; then echo y; else ls ~/x; fi; find ~/x 2>/dev/null | wc -l")).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags("case $m in a) ls ~/x ;; esac; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("for d in $L; do ls ~/x; done; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("if c; then ls ~/x; else find ~/x 2>/dev/null | wc -l; fi")).toEqual([`${COUNT}:warn`]);
    });

    it("run by xargs, which runs nothing on an empty input", () => {
        expect(tags("find ./nope -type f 2>/dev/null | xargs -I{} ls ./nope/{} | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("fd foo | xargs ls ~/x; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("a sibling that runs whenever the producer runs still covers", () => {
        expect(tags("if ls ~/x; then echo y; fi; find ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls ~/x 2>&1 | head && find ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags('for d in a b; do ls "$d" | head; find "$d" 2>/dev/null | wc -l; done')).toEqual([]);
        expect(tags("if c; then ls ~/x; find ~/x 2>/dev/null | wc -l; fi")).toEqual([]);
        expect(tags("f() { ls ~/x; find ~/x 2>/dev/null | wc -l; }")).toEqual([]);
    });
});

describe("stderr-discarded-then-counted, a covered path: a sibling whose error never reaches the terminal covers nothing", () => {
    it("2>&1 into a counter, grep -q, a zero count, a filter or a file", () => {
        for (const tail of [
            "| wc -l",
            "| grep -c x",
            "| grep -q x",
            "| head -0",
            "| grep foo",
            "| cut -c1-10",
            "| tail -n +2",
            "| sed -n 1p",
            "| sed 'd'",
            "| sed q",
            "| sed 's/.*//'",
            "| sed 's/[a-z]//g'",
            "| sed 's/\\w//g'",
            "| sed 's/x\\+//'",
            "| sed -e 's/a/b/' -e d",
            "| sed -f fix.sed",
            "| sed 's/a/b/' notes.txt",
            "| sed -i.bak s/a/b/ notes.txt",
            "| sed -z s/a/b/",
            "| sed 's/a/b/w out.txt'",
            "| head > /tmp/o",
        ]) {
            expect(tags(`ls ./nope 2>&1 ${tail}; find ./nope 2>/dev/null | wc -l`)).toEqual([`${COUNT}:warn`]);
        }
    });

    it("|& into a counter", () => {
        expect(tags("ls ./nope |& wc -l; find ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls ~/x |& head; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("2>&1 into a capture", () => {
        expect(tags("out=$(ls ./nope 2>&1); find ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("out=`ls ./nope 2>&1`; find ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("an error merged into a pipe that prints its lines still shows", () => {
        expect(tags("ls ~/x 2>&1 | sed 's|/a||' | head -20; find ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags('du -sh "$R" 2>&1 | tail -1; find "$R" -type d 2>/dev/null | wc -l')).toEqual([]);
        expect(tags("ls ~/x 2>&1 | grep -v total; ls ~/x 2>/dev/null | wc -l")).toEqual([]);

        // sed keeps the error line when its program only swaps fixed text, whatever the delimiter or the count.
        for (const sed of [
            "sed 's/^/  /'",
            "sed -E -e 's|/tmp||g' -e 's/a;b/c/'",
            "sed --expression='s/x/y/2;s.a.b.'",
        ]) {
            expect(tags(`ls ~/x 2>&1 | ${sed}; ls ~/x 2>/dev/null | wc -l`)).toEqual([]);
        }
    });

    it("a capture keeps only stdout: the sibling's stderr still shows", () => {
        expect(tags("out=$(ls ~/x); find ~/x 2>/dev/null | wc -l")).toEqual([]);
    });
});

describe("stderr-discarded-then-counted, a covered path: compound, exec and sh -c redirects around the sibling", () => {
    it("a group or subshell that discards or files stderr", () => {
        expect(tags("{ ls ./nope; } 2>/tmp/e; ls ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("( ls ./nope ) 2>/dev/null; ls ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("{ ls ./nope; } >/dev/null 2>&1; ls ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("{ ls ~/x 2>&1; } | wc -l; ls ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("{ ls ~/x; } 2>&1 | head; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("( ls ~/x ); ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a loop whose done line discards stderr, after an input redirect too", () => {
        expect(tags("for d in a; do ls ~/x; find ~/x 2>/dev/null | wc -l; done 2>/dev/null")).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags("while read l; do ls ~/x; ls ~/x 2>/dev/null | wc -l; done < in.txt 2>/dev/null")).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags("while read l; do ls ~/x; ls ~/x 2>/dev/null | wc -l; done < in.txt")).toEqual([]);
        expect(tags("while read l; do ls ./nope; done < in.txt 2>/dev/null; ls ./nope 2>/dev/null | wc -l")).toEqual([
            `${COUNT}:warn`,
        ]);
    });

    it("exec 2>/dev/null hides every later stderr; exec 2>&1 does not", () => {
        expect(tags("exec 2>/dev/null; ls ./nope; ls ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("exec 2>&1; ls ~/x; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a sh -c wrapper that discards stderr, or pipes it into a counter", () => {
        expect(tags("zsh -c 'ls ./nope' 2>/dev/null; find ./nope 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags('bash -c "ls ./nope" &>/dev/null; find ./nope 2>/dev/null | wc -l')).toEqual([`${COUNT}:warn`]);
        expect(tags("zsh -c 'ls ~/x' 2>&1 | wc -l; find ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("zsh -c 'ls ~/x'; find ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("zsh -c 'ls ~/x' 2>&1 | head; find ~/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("a shell fed a heredoc carries its redirects, its pipe and its condition into the body", () => {
        const after = "find ./nope 2>/dev/null | wc -l";

        expect(tags(`bash <<'B' 2>/dev/null\nls ./nope\nB\n${after}`)).toEqual([`${COUNT}:warn`]);
        expect(tags(`bash <<'B' 2>&1 | wc -l\nls ./nope\nB\n${after}`)).toEqual([`${COUNT}:warn`]);
        expect(tags(`zsh <<-EOF 2>/dev/null\n\tls ./nope\n\tEOF\n${after}`)).toEqual([`${COUNT}:warn`]);
        expect(tags(`[ -d ./nope ] && bash <<'B'\nls ./nope\nB\n${after}`)).toEqual([`${COUNT}:warn`]);
        expect(tags(`bash <<'B'\nls ./nope\nB\n${after}`)).toEqual([]);
        expect(tags(`bash <<-EOF\n\tls ./nope\n\tEOF\n${after}`)).toEqual([]);
    });

    it("a heredoc body ends at its delimiter line, and a cat heredoc is data", () => {
        expect(tags("bash <<'B' 2>/dev/null\necho hi\nB\nls ~/x\nfind ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("cat <<'B'\nls ~/x\nB\nfind ~/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("a keyword inside a path or a parameter is not a compound command", () => {
        expect(tags("ls ~/x 2>&1 | head; find ~/x/done 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls ${D} 2>&1 | head; ls ${D} 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("ls ~/fi 2>&1 | head; ls ~/fi 2>/dev/null | wc -l")).toEqual([]);
    });
});

describe("stderr-discarded-then-counted, a covered path: a sibling that reads only the entry", () => {
    it("stat or ls -d of a parent says nothing about a child", () => {
        expect(tags('stat -f "%N" ./real; find ./real/typo -type f 2>/dev/null | wc -l')).toEqual([`${COUNT}:warn`]);
        expect(tags("ls -ld ./real | cut -c1-10; ls ./real/typo 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls -ld ~/Downloads; ls ~/Downloads/*.har 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("find ~/x -maxdepth 0; ls ~/x/a 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("grep foo ~/x | head; ls ~/x/a 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("stat or ls -d of the same folder succeeds where a listing is refused", () => {
        expect(tags("ls -d ~/Downloads 2>&1; find ~/Downloads -name '*.har' 2>/dev/null | wc -l")).toEqual([
            `${COUNT}:warn`,
        ]);
        expect(tags('ls -lOd "$Q" "$Q/BT_backup" 2>&1; ls $Q/BT_backup 2>/dev/null | wc -l')).toEqual([
            `${COUNT}:warn`,
        ]);
    });

    it("the same entry read the same way, a path under it, or a recursive grep of a parent covers", () => {
        expect(tags("stat ~/x; ls -d ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("stat ~/x/a; find ~/x 2>/dev/null | wc -l")).toEqual([]);
        expect(tags("grep -r foo ~/x | head; ls ~/x/a 2>/dev/null | wc -l")).toEqual([]);
    });
});

describe("stderr-discarded-then-counted, a covered path: operands the reader used to miss", () => {
    it("rg --files takes no pattern, so its first word is a path", () => {
        expect(tags("rg --files ~/x | head; ls ~/x 2>/dev/null | wc -l")).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// awk END aggregates, tsc and tsgo, scratch paths, dd short reads
// ---------------------------------------------------------------------------

describe("stderr-discarded-then-counted: an awk END aggregate is a counter", () => {
    it("blocks an awk that prints only in END, and the read note stays quiet", () => {
        expect(
            tags(
                "find . -type f -print0 2>/dev/null | xargs -0 stat -f '%z' | awk '{s+=$1} END {printf \"%.1f MB\\n\", s/1048576}'"
            )
        ).toEqual([`${COUNT}:warn`]);
        expect(tags("cmd 2>/dev/null | awk 'END {print NR}'")).toEqual([`${COUNT}:warn`]);
        expect(tags("cmd 2>/dev/null | awk -F, '{s+=$2} END {print s}'")).toEqual([`${COUNT}:warn`]);
        expect(tags("cmd 2>/dev/null | gawk -v n=0 '{n++} END {print n}'")).toEqual([`${COUNT}:warn`]);
        expect(tags("cmd 2>/dev/null | awk 'BEGIN {print \"n\"} {n++} END {print n}'")).toEqual([`${COUNT}:warn`]);
    });

    it("an awk that prints a line outside END, or reads its program from a file, stays a reader", () => {
        expect(tags("cmd 2>/dev/null | awk '{print} END{print \"done\"}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk '{printf \"%s\\n\", $1} END {print NR}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk '{print \"END {\"}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk -f sum.awk")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk '{s+=$1}'")).toEqual([]);
    });

    it("a pattern with no action prints each line it matches, so the awk stays a reader", () => {
        expect(tags("cmd 2>/dev/null | awk '/x/; END {print NR}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk 'NR<5 END {print NR}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk '1; END{print \"total\", NR}'")).toEqual([]);
        expect(tags("cmd 2>/dev/null | awk '/print/ {n++} END {print n+0}'")).toEqual([`${COUNT}:warn`]);
    });
});

describe("stderr-discarded-then-counted: tsc and tsgo print their errors on stdout", () => {
    it("the corrected command keeps the compiler's exit status visible", () => {
        const command =
            'sed -n 1,25p tsconfig.json; bunx tsgo --noEmit -p tsconfig.json --listFilesOnly 2>/dev/null | rg -c "probe-models.ts"';

        expect(tags(command)).toEqual([`${COUNT}:warn`]);
        expect(violation(command, COUNT)?.suggestion).toBe(
            'sed -n 1,25p tsconfig.json; { bunx tsgo --noEmit -p tsconfig.json --listFilesOnly; echo "tsgo rc=$?" >&2; } | rg -c "probe-models.ts"'
        );
        expect(expectSuggestionClean(command, COUNT)).toContain('echo "tsgo rc=$?" >&2; }');
    });

    it("tsc and tsgo, directly or through npx and bun x", () => {
        expect(violation("tsc --noEmit 2>/dev/null | grep -c error", COUNT)?.suggestion).toBe(
            '{ tsc --noEmit; echo "tsc rc=$?" >&2; } | grep -c error'
        );
        expect(violation("npx tsc -p . 2>/dev/null | wc -l", COUNT)?.suggestion).toBe(
            '{ npx tsc -p .; echo "tsc rc=$?" >&2; } | wc -l'
        );
        expect(violation("bun x tsgo 2>/dev/null | wc -l", COUNT)?.suggestion).toBe(
            '{ bun x tsgo; echo "tsgo rc=$?" >&2; } | wc -l'
        );
    });

    it("the value of -p or --package names the package, so the program after it is the compiler", () => {
        const wraps: Array<[string, string]> = [
            ["npx -p typescript tsc --noEmit", "tsc"],
            ["npx --package typescript tsc", "tsc"],
            ["npx --package=typescript tsc", "tsc"],
            ["bunx -p typescript tsc", "tsc"],
            ["bun x --package @typescript/native-preview tsgo", "tsgo"],
            ["pnpm dlx --package typescript tsc", "tsc"],
            ["yarn dlx -p typescript tsc", "tsc"],
            ["npm exec -- tsc", "tsc"],
            ["npm exec tsc --noEmit", "tsc"],
            ["npm exec --package=typescript -- tsc", "tsc"],
        ];

        for (const [producer, word] of wraps) {
            expect(violation(`${producer} 2>/dev/null | wc -l`, COUNT)?.suggestion).toBe(
                `{ ${producer}; echo "${word} rc=$?" >&2; } | wc -l`
            );
        }
    });

    it("a runner whose program is not a compiler only loses its redirect", () => {
        expect(violation("npx -p tsc eslint . 2>/dev/null | wc -l", COUNT)?.suggestion).toBe(
            "npx -p tsc eslint . | wc -l"
        );
        expect(violation("npm exec eslint 2>/dev/null | wc -l", COUNT)?.suggestion).toBe("npm exec eslint | wc -l");
        expect(violation("pnpm dlx -p tsc 2>/dev/null | wc -l", COUNT)?.suggestion).toBe("pnpm dlx -p tsc | wc -l");
    });

    it("in an unquoted heredoc a shell reads, the status line escapes $? once", () => {
        expect(violation("bash <<EOF\ntsgo --noEmit 2>/dev/null | wc -l\nEOF", COUNT)?.suggestion).toBe(
            'bash <<EOF\n{ tsgo --noEmit; echo "tsgo rc=\\$?" >&2; } | wc -l\nEOF'
        );
        expect(violation("sudo zsh -s <<-EOF\n\tbunx tsc 2>/dev/null | wc -l\n\tEOF", COUNT)?.suggestion).toBe(
            'sudo zsh -s <<-EOF\n\t{ bunx tsc; echo "tsc rc=\\$?" >&2; } | wc -l\n\tEOF'
        );
        expect(violation("bash -c 'bash <<EOF\ntsgo 2>/dev/null | wc -l\nEOF'", COUNT)?.suggestion).toBe(
            "bash -c 'bash <<EOF\n{ tsgo; echo \"tsgo rc=\\$?\" >&2; } | wc -l\nEOF'"
        );
    });

    it("a quoted heredoc, or a compiler after the heredoc, keeps $? as it is", () => {
        expect(violation("bash <<'EOF'\ntsgo 2>/dev/null | wc -l\nEOF", COUNT)?.suggestion).toBe(
            "bash <<'EOF'\n{ tsgo; echo \"tsgo rc=$?\" >&2; } | wc -l\nEOF"
        );
        expect(violation("bash <<EOF\necho hi\nEOF\ntsgo 2>/dev/null | wc -l", COUNT)?.suggestion).toBe(
            'bash <<EOF\necho hi\nEOF\n{ tsgo; echo "tsgo rc=$?" >&2; } | wc -l'
        );
    });

    it("a heredoc the scan marks as not fed, or whose command is not a shell, escapes nothing", () => {
        const scan = scanShell("bash <<EOF\ntsgo 2>/dev/null | wc -l\nEOF");
        const notFed = { ...scan, heredocs: scan.heredocs.map((h) => ({ ...h, fed: false })) };

        expect(stderrDiscardedThenCounted.detect(notFed)?.suggestion).toBe(
            'bash <<EOF\n{ tsgo; echo "tsgo rc=$?" >&2; } | wc -l\nEOF'
        );
    });

    it("an unquoted heredoc whose command is not a shell only loses the redirect: the local shell expands its $?", () => {
        // The scan may read these bodies as code, but echo, ssh and docker are the commands.
        for (const opener of ["echo sh <<EOF", "ssh host bash <<EOF", "docker exec -i c sh <<EOF"]) {
            expect(violation(`${opener}\ntsgo 2>/dev/null | wc -l\nEOF`, COUNT)?.suggestion).toBe(
                `${opener}\ntsgo | wc -l\nEOF`
            );
        }
    });

    it("a compiler in an unescaped $(…) inside the heredoc keeps $?: the shell around the heredoc runs it", () => {
        expect(violation('bash <<EOF\necho "n=$(tsgo 2>/dev/null | wc -l)"\nEOF', COUNT)?.suggestion).toBe(
            'bash <<EOF\necho "n=$({ tsgo; echo "tsgo rc=$?" >&2; } | wc -l)"\nEOF'
        );
        expect(
            violation('sh <<EOF\nfor f in a; do echo "$(tsgo 2>/dev/null | wc -l)"; done\nEOF', COUNT)?.suggestion
        ).toBe('sh <<EOF\nfor f in a; do echo "$({ tsgo; echo "tsgo rc=$?" >&2; } | wc -l)"; done\nEOF');
        // `\\$(` is an escaped backslash, so the shell around the heredoc still runs the substitution.
        expect(violation("bash <<EOF\nn=\\\\$(tsgo 2>/dev/null | wc -l)\nEOF", COUNT)?.suggestion).toBe(
            'bash <<EOF\nn=\\\\$({ tsgo; echo "tsgo rc=$?" >&2; } | wc -l)\nEOF'
        );
    });

    it("a compiler in an escaped \\$(…) inside the heredoc escapes $? once: the shell it feeds runs it", () => {
        expect(violation("bash <<EOF\nn=\\$(tsgo 2>/dev/null | wc -l); echo \\$n\nEOF", COUNT)?.suggestion).toBe(
            'bash <<EOF\nn=\\$({ tsgo; echo "tsgo rc=\\$?" >&2; } | wc -l); echo \\$n\nEOF'
        );
    });

    it("a $(…) in a double-quoted body runs in the shell around it, so its $? stays and \\$(…) escapes once", () => {
        expect(violation('sh -c "n=$(tsgo 2>/dev/null | wc -l); echo n=\\$n"', COUNT)?.suggestion).toBe(
            'sh -c "n=$({ tsgo; echo "tsgo rc=$?" >&2; } | wc -l); echo n=\\$n"'
        );
        expect(violation('sh -c "n=\\$(tsgo 2>/dev/null | wc -l); echo n=\\$n"', COUNT)?.suggestion).toBe(
            'sh -c "n=\\$({ tsgo; echo \\"tsgo rc=\\$?\\" >&2; } | wc -l); echo n=\\$n"'
        );
    });

    it("the shell before << is found past a $(…) on its line, a continuation line, or a heredoc in a $(…)", () => {
        const body = "\ntsgo 2>/dev/null | wc -l\nEOF";
        const escaped = '\n{ tsgo; echo "tsgo rc=\\$?" >&2; } | wc -l\nEOF';

        for (const [opener, after] of [
            ["X=$(pwd) bash <<EOF", ""],
            ['bash -s -- "$(date +%s)" <<EOF', ""],
            ["env \\\n  bash <<EOF", ""],
            ["sudo \\\n  bash <<EOF", ""],
            ["{ bash <<EOF", "\n}"],
            ["if true; then bash <<EOF", "\nfi"],
            ["true && nice bash <<EOF", ""],
            ["out=$(bash <<EOF", "\n); echo $out"],
        ]) {
            expect(violation(`${opener}${body}${after}`, COUNT)?.suggestion).toBe(`${opener}${escaped}${after}`);
        }
    });

    it("a heredoc inside a double-quoted body, or two unquoted heredocs, only lose the redirect", () => {
        expect(violation('zsh -c "bash <<EOF\ntsgo 2>/dev/null | wc -l\nEOF"', COUNT)?.suggestion).toBe(
            'zsh -c "bash <<EOF\ntsgo | wc -l\nEOF"'
        );
        expect(violation("bash <<A\nbash <<B\ntsgo 2>/dev/null | wc -l\nB\nA", COUNT)?.suggestion).toBe(
            "bash <<A\nbash <<B\ntsgo | wc -l\nB\nA"
        );
    });

    it("other hits of the same call only lose their redirect", () => {
        expect(violation("ls a 2>/dev/null | wc -l; bunx tsgo 2>/dev/null | rg -c x", COUNT)?.suggestion).toBe(
            'ls a | wc -l; { bunx tsgo; echo "tsgo rc=$?" >&2; } | rg -c x'
        );
    });

    it("a do, then or else in front stays outside the braces", () => {
        expect(violation("for p in a b; do tsgo -p $p 2>/dev/null | wc -l; done", COUNT)?.suggestion).toBe(
            'for p in a b; do { tsgo -p $p; echo "tsgo rc=$?" >&2; } | wc -l; done'
        );
        expect(violation("while read p; do tsc -p $p 2>/dev/null | wc -l; done < list", COUNT)?.suggestion).toBe(
            'while read p; do { tsc -p $p; echo "tsc rc=$?" >&2; } | wc -l; done < list'
        );
        expect(
            violation("if true; then tsgo 2>/dev/null | wc -l; else tsc 2>/dev/null | wc -l; fi", COUNT)?.suggestion
        ).toBe(
            'if true; then { tsgo; echo "tsgo rc=$?" >&2; } | wc -l; else { tsc; echo "tsc rc=$?" >&2; } | wc -l; fi'
        );
    });

    it("inside a double-quoted body the status line is escaped once; in a backtick only the redirect goes", () => {
        expect(violation('zsh -c "bunx tsgo --noEmit 2>/dev/null | rg -c error"', COUNT)?.suggestion).toBe(
            'zsh -c "{ bunx tsgo --noEmit; echo \\"tsgo rc=\\$?\\" >&2; } | rg -c error"'
        );
        expect(violation("zsh -c 'bunx tsgo 2>/dev/null | rg -c error'", COUNT)?.suggestion).toBe(
            "zsh -c '{ bunx tsgo; echo \"tsgo rc=$?\" >&2; } | rg -c error'"
        );
        expect(violation("n=`tsgo 2>/dev/null | wc -l`", COUNT)?.suggestion).toBe("n=`tsgo | wc -l`");
    });

    it("a |& after the compiler becomes |, so the status line is not counted", () => {
        expect(violation("bunx tsgo --noEmit 2>/dev/null |& rg -c error", COUNT)?.suggestion).toBe(
            '{ bunx tsgo --noEmit; echo "tsgo rc=$?" >&2; } | rg -c error'
        );
    });

    it("the right text says why", () => {
        const text = renderViolation(violation("tsc 2>/dev/null | wc -l", COUNT) as ShellViolation);

        expect(text).toContain("tsc and tsgo print their errors on stdout");
    });
});

describe("stderr-discarded-then-counted, scratch: a literal path under /tmp", () => {
    it("quiet for ls, find, fd, du and stat", () => {
        for (const command of [
            "ls /tmp/cc/x/out 2>/dev/null | wc -l",
            "find /private/tmp/x -type f 2>/dev/null | wc -l",
            "fd -t f . /tmp/x 2>/dev/null | wc -l",
            "du -a /tmp/x 2>/dev/null | wc -l",
            "stat -f %z /tmp/x/a 2>/dev/null | wc -l",
            "ls /tmp/a 2>/dev/null | wc -l; echo \"n=$(find '/tmp/b c' 2>/dev/null | wc -l)\"",
        ]) {
            expect(tags(command)).toEqual([]);
        }
    });

    it("the warn stays for a variable, a glob, a relative path, a path outside /tmp or another producer", () => {
        for (const command of [
            "ls $S/out 2>/dev/null | wc -l",
            "ls /tmp/x/*.log 2>/dev/null | wc -l",
            "ls /tmp/../Users/x 2>/dev/null | wc -l",
            "ls ~/x 2>/dev/null | wc -l",
            "ls /tmp/a 2>/dev/null | wc -l; ls ~/b 2>/dev/null | wc -l",
            "rg -l x /tmp/x 2>/dev/null | wc -l",
            "cat /tmp/x 2>/dev/null | wc -l",
            "fd foo 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }

        expect(tagsIn("/tmp/x", "ls out 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("the warn stays for /tmp itself, a link out of /tmp and a folder that refuses the listing", () => {
        const dir = mkdtempSync("/tmp/devnull-scratch-");
        mkdirSync(`${dir}/open`);
        mkdirSync(`${dir}/closed`);
        symlinkSync("/usr", `${dir}/link`);

        try {
            // /tmp holds other users' folders, and the link reads a tree outside it.
            expect(tags("find /tmp/ -name x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
            expect(tags(`ls ${dir}/link 2>/dev/null | wc -l`)).toEqual([`${COUNT}:warn`]);
            // A readable folder and a missing path stay quiet.
            expect(tags(`ls ${dir}/open 2>/dev/null | wc -l`)).toEqual([]);
            expect(tags(`ls ${dir}/missing 2>/dev/null | wc -l`)).toEqual([]);

            // Root lists a folder whatever its mode, so the refusal needs another user.
            if (process.getuid?.() !== 0) {
                chmodSync(`${dir}/closed`, 0o000);
                expect(tags(`ls ${dir}/closed 2>/dev/null | wc -l`)).toEqual([`${COUNT}:warn`]);
            }
        } finally {
            chmodSync(`${dir}/closed`, 0o700);
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("an unknown ls, du or stat flag also prints 0, so the warn stays", () => {
        expect(tags("ls --colr /tmp/cc/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("du -d x /tmp/cc/x 2>/dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
        expect(tags("ls -la /tmp/cc/x 2>/dev/null | wc -l")).toEqual([]);
    });

    it("find primaries and fd flags that read no other path and run nothing stay quiet", () => {
        for (const command of [
            "find /tmp/cc/x -name '*.log' -type f 2>/dev/null | wc -l",
            "find -L /tmp/x -maxdepth 2 \\( -name a -o -iname 'b*' \\) ! -empty -print 2>/dev/null | wc -l",
            "find /tmp/x -mindepth 1 -mtime -1 -mmin +5 -size +1k -newermt 2026-01-01 2>/dev/null | wc -l",
            "find /tmp/x -path '*/node_modules' -prune -o -not -type d,l -print0 2>/dev/null | wc -l",
            "find -s /tmp/x -depth -newermt '2026-01-01 10:00' -a -ipath '*/A/*' -or -true 2>/dev/null | wc -l",
            "fd -H -I -t f -e log -d 3 -g '*.log' /tmp/x 2>/dev/null | wc -l",
            "fd -a -0 -1 -L -E '*.tmp' '\\.log$' /tmp/x 2>/dev/null | wc -l",
            "fd --type=file --max-depth=2 --hidden -S +1k '.*' /tmp/x 2>/dev/null | wc -l",
            "fd -uu -F 'a(b' /tmp/x 2>/dev/null | wc -l",
            "fd -p 'cc/x' /tmp/cc 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([]);
        }
    });

    it("a misspelled or unknown find primary, a bad value or a broken expression keeps the warn", () => {
        for (const command of [
            "find /tmp/cc/x -nmae '*.log' 2>/dev/null | wc -l",
            "find /tmp/x -name 2>/dev/null | wc -l",
            "find /tmp/x -name a -o 2>/dev/null | wc -l",
            "find /tmp/x \\( -name a 2>/dev/null | wc -l",
            "find /tmp/x \\( \\) 2>/dev/null | wc -l",
            "find /tmp/x -name a extra 2>/dev/null | wc -l",
            "find /tmp/x -maxdepth x 2>/dev/null | wc -l",
            "find /tmp/x -type x 2>/dev/null | wc -l",
            "find /tmp/x -size 1m 2>/dev/null | wc -l",
            "find /tmp/x -mmin 1h 2>/dev/null | wc -l",
            "find /tmp/x -newermt yesterday 2>/dev/null | wc -l",
            "find /tmp/x -newermt 2026-02-30 2>/dev/null | wc -l",
            "find /tmp/x -regex '[' 2>/dev/null | wc -l",
            "find /tmp/x -user nobody2 2>/dev/null | wc -l",
            "find -X /tmp/x 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }
    });

    it("a find primary that names another path or runs a command keeps the warn", () => {
        for (const command of [
            "find /tmp/x -newer ~/Library/Preferences/a.plist 2>/dev/null | wc -l",
            "find /tmp/x -newer /tmp/y 2>/dev/null | wc -l",
            "find /tmp/x -anewer /tmp/y 2>/dev/null | wc -l",
            "find /tmp/x -neweram /tmp/y 2>/dev/null | wc -l",
            "find /tmp/x -samefile ~/a 2>/dev/null | wc -l",
            "find /tmp/x -fprint /tmp/out 2>/dev/null | wc -l",
            "find /tmp/x -exec cat {} \\; 2>/dev/null | wc -l",
            "find /tmp/x -execdir ls {} + 2>/dev/null | wc -l",
            "find /tmp/x -ok rm {} \\; 2>/dev/null | wc -l",
            "find /tmp/x -name a -delete 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }
    });

    it("an fd flag that names another path, runs a command or takes a bad value, or a bad pattern, keeps the warn", () => {
        for (const command of [
            "fd --base-directory ~/Library x /tmp/x 2>/dev/null | wc -l",
            "fd -C ~/Library x /tmp/x 2>/dev/null | wc -l",
            "fd --search-path ~/x . /tmp/x 2>/dev/null | wc -l",
            "fd --ignore-file ~/.ignore . /tmp/x 2>/dev/null | wc -l",
            "fd -x cat . /tmp/x 2>/dev/null | wc -l",
            "fd -X ls . /tmp/x 2>/dev/null | wc -l",
            "fd --exec cat . /tmp/x 2>/dev/null | wc -l",
            "fd -l . /tmp/x 2>/dev/null | wc -l",
            "fd -t foo . /tmp/x 2>/dev/null | wc -l",
            "fd -S 500 . /tmp/x 2>/dev/null | wc -l",
            "fd -j 0 . /tmp/x 2>/dev/null | wc -l",
            "fd --hidn . /tmp/x 2>/dev/null | wc -l",
            "fd '*.log' /tmp/x 2>/dev/null | wc -l",
            "fd -g '[' /tmp/x 2>/dev/null | wc -l",
            "fd -E '[' . /tmp/x 2>/dev/null | wc -l",
            "fd 'a/b' /tmp/x 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }
    });

    it("fd flags that fd refuses together, or -g with --regex, keep the warn", () => {
        for (const command of [
            "fd -F -g x /tmp/x 2>/dev/null | wc -l",
            "fd --glob --fixed-strings x /tmp/x 2>/dev/null | wc -l",
            "fd --exact-depth 1 -d 2 . /tmp/x 2>/dev/null | wc -l",
            "fd --exact-depth 1 --min-depth 1 . /tmp/x 2>/dev/null | wc -l",
            "fd --exact-depth=1 --prune . /tmp/x 2>/dev/null | wc -l",
            "fd --prune -S +1k . /tmp/x 2>/dev/null | wc -l",
            "fd -g --regex '*.log' /tmp/x 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }
    });

    it("a find option cluster of d, s and x alone, which bfs refuses, keeps the warn", () => {
        for (const command of [
            "find -dx /tmp/x -name a 2>/dev/null | wc -l",
            "find -xs /tmp/x -name a 2>/dev/null | wc -l",
            "find -dd /tmp/x -name a 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }

        for (const command of [
            "find -x /tmp/x -name a 2>/dev/null | wc -l",
            "find -Hsx /tmp/x -name a 2>/dev/null | wc -l",
            "find -dL /tmp/x -name a 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([]);
        }
    });

    it("a number or a date that find or fd cannot hold keeps the warn", () => {
        for (const command of [
            "find /tmp/x -maxdepth 99999999999999999999 2>/dev/null | wc -l",
            "find /tmp/x -mmin 99999999999999999999 2>/dev/null | wc -l",
            "find /tmp/x -size 99999999999999999999 2>/dev/null | wc -l",
            "find /tmp/x -size 9999999T 2>/dev/null | wc -l",
            "find /tmp/x -size +9999P 2>/dev/null | wc -l",
            "find /tmp/x -newermt 0001-01-01 2>/dev/null | wc -l",
            "find /tmp/x -newermt 1970-01-01 2>/dev/null | wc -l",
            "find /tmp/x -newermt 2039-01-01 2>/dev/null | wc -l",
            "fd -j 99999999999999999999 . /tmp/x 2>/dev/null | wc -l",
            "fd -d 99999999999999999999 . /tmp/x 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([`${COUNT}:warn`]);
        }

        for (const command of [
            "find /tmp/x -maxdepth 999999999 -size 999999T 2>/dev/null | wc -l",
            "find /tmp/x -size -999P -newermt 1971-01-01 2>/dev/null | wc -l",
            "find /tmp/x -newermt '2038-12-31 23:59:59' 2>/dev/null | wc -l",
            "fd -j 8 -d 999999999 . /tmp/x 2>/dev/null | wc -l",
        ]) {
            expect(tags(command)).toEqual([]);
        }
    });
});

describe("stderr-discarded-then-read: a zero count passes nothing", () => {
    const zeroCounts = ["-0", "-n 0", "-n0", "--lines=0", "-c 0", "-c0", "--bytes=0"];

    for (const reader of ["head", "tail"]) {
        for (const count of zeroCounts) {
            it(`${reader} ${count} is not a reader`, () => {
                expect(tags(`sed -n 1,5p f.c 2>/dev/null | ${reader} ${count}`)).toEqual([]);
            });
        }
    }

    it("nothing after the zero count reads the producer", () => {
        expect(tags("cmd 2>/dev/null | head -0 | grep x")).toEqual([]);
        expect(tags("cmd 2>/dev/null | tail -n 0 | wc -l")).toEqual([]);
        expect(tags("f=$(fd -t f -d 3 . Projects 2>/dev/null | head -0)")).toEqual([]);
    });

    it("a reader before the zero count still reads it", () => {
        expect(tags("cmd 2>/dev/null | grep x | head -0")).toEqual([]);
    });

    it("a non-zero count stays a reader", () => {
        expect(tags("sed -n 1,5p f.c 2>/dev/null | head -1")).toEqual([]);
        expect(tags("cmd 2>/dev/null | head -n 10")).toEqual([]);
        expect(tags("cmd 2>/dev/null | tail -c 100")).toEqual([]);
        expect(tags("cmd 2>/dev/null | tail -n +0")).toEqual([]);
    });
});

describe("mdfind: stderr is locale chatter, its errors go to stdout", () => {
    it("neither rule fires on an mdfind producer", () => {
        expect(tags('mdfind -name "t3code" 2>/dev/null | head -20')).toEqual([]);
        expect(tags("mdfind -onlyin ~/x 'kind:pdf' 2>/dev/null | wc -l")).toEqual([]);
        expect(
            tags(
                'ls ~/.t3 2>&1 | head -50; mdfind -name "t3code" 2>/dev/null | head -20; ls /Applications | grep -i t3'
            )
        ).toEqual([]);
    });
});

describe("adversarial: 2>/dev/null spelled differently", () => {
    it("2> /dev/null with a space", () => {
        expect(tags("ls x 2> /dev/null | head")).toEqual([]);
        expect(tags("ls x 2>  /dev/null | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("2>/dev/null before other arguments", () => {
        expect(tags("ls 2>/dev/null x | head")).toEqual([]);
    });

    it("2>/dev/null with a following 2>&1 is still a discard of stderr", () => {
        expect(tags("ls x 2>/dev/null 2>&1 | wc -l")).toEqual([`${COUNT}:warn`]);
    });

    it("2>>/dev/null (append) is not matched, and that is documented", () => {
        expect(tags("ls x 2>>/dev/null | wc -l")).toEqual([]);
    });

    it("stderr redirected to a file is fine", () => {
        expect(tags("ls x 2>/tmp/err.txt | wc -l")).toEqual([]);
        expect(tags("ls x 2>/dev/stderr | wc -l")).toEqual([]);
    });

    it("only the statement with the redirect is reported", () => {
        const command = "ls a | wc -l\nls b 2>/dev/null | wc -l";
        const v = violation(command, COUNT);

        expect(v?.matched).toBe("ls b 2>/dev/null | wc -l");
        expect(v?.index).toBe(command.indexOf("ls b"));
    });
});

describe("adversarial: loops and conditions", () => {
    it("finds context hidden in a while loop condition", () => {
        expect(tags("while ! lsof -ti :3000 2>/dev/null | head -1 | grep -q .; do sleep 1; done")).toEqual([]);
    });
});

describe("corpus fixtures that must fire", () => {
    const cases: Array<[string, string[]]> = [
        [
            "sqlite3 ~/.genesis-tools/question/qa.db \"SELECT file FROM ingest_offsets WHERE file LIKE '%/log/%'\" 2>/dev/null | wc -l",
            [`${COUNT}:warn`],
        ],
        [
            "cat /tmp/tasks/x.output 2>/dev/null; echo \"--- copy progress ---\"; find /Users/alice/.claude.bkp -type f 2>/dev/null | wc -l | tr -d ' '",
            [`${COUNT}:warn`],
        ],
        ['echo "files: $(find /Users/alice/.claude.test.clone -type f 2>/dev/null | wc -l)"', [`${COUNT}:warn`]],
        [
            "ls database/seeders/E2e/*.php 2>/dev/null | wc -l | tr -d ' '; echo \"tracked E2e count:\"; git ls-files database/seeders/E2e/ | wc -l | tr -d ' '",
            [`${COUNT}:warn`],
        ],
        ['TOTAL=$(ls -1 */*.jsonl 2>/dev/null | wc -l)\necho "total jsonl files: $TOTAL"', [`${COUNT}:warn`]],
        [
            "git push 2>&1 | tail -2; cd repo && git log --oneline -2 | cat; echo \"--- GT unpushed: $(git log --oneline @{u}..HEAD 2>/dev/null | wc -l | tr -d ' ') ---\"",
            [`${COUNT}:warn`],
        ],
        [
            'aws s3 ls s3://bucket/ --profile $P 2>/dev/null | rg -c "backups-prod" | xargs -I{} echo "retained: {}"',
            [`${COUNT}:warn`],
        ],
        [
            'for ref in origin/master origin/feature/next; do printf "%-22s " "$ref"; git ls-tree -r --name-only "$ref" 2>/dev/null | rg -c \'buildLogoutUrl\' || echo 0; done',
            [`${COUNT}:warn`],
        ],
        ['xcrun simctl list devices 2>/dev/null | grep -c "unavailable" || echo "0"', [`${COUNT}:warn`]],
        [
            'C=$(cd wt && gh pr checks 299 2>/dev/null | grep -c pending); if [ "${C:-1}" -eq 0 ]; then break; fi',
            [`${COUNT}:warn`],
        ],
        [
            "lsof -p 2108 2>/dev/null | wc -l; echo \"--- by type ---\"; lsof -p 2108 2>/dev/null | awk '{print $5}' | sort | uniq -c | sort -rn | head",
            [`${COUNT}:warn`],
        ],
        [
            'cd ~/.claude/projects 2>/dev/null || exit 1\nls -td */ 2>/dev/null | head -3\nfor d in */; do\n  n=$(ls "$d"agent-*.jsonl 2>/dev/null | wc -l | tr -d \' \')\n  [ "$n" != "0" ] && echo "  $n in $d"\ndone 2>/dev/null | head',
            [`${COUNT}:warn`],
        ],
    ];

    for (const [command, expected] of cases) {
        it(`${expected.join(" + ")}: ${command.slice(0, 70).replace(/\n/g, "⏎")}`, () => {
            expect(tags(command)).toEqual(expected);
        });
    }
});

describe("what the model reads", () => {
    it("the counted block explains the zero and offers the readable form", () => {
        const text = renderViolation(violation("ls ~/Downloads/*.har 2>/dev/null | wc -l", COUNT) as ShellViolation);

        expect(text).toContain("[warn] 2>/dev/null then a count: a failure reads as 0 or a blank");
        expect(text).toContain("permission error");
        expect(text).toContain("`wc -l` and `grep -c` then print 0");
        expect(text).toContain("`rg -c` prints nothing");
        expect(text).toContain("test for them, so that absence prints a word and a typo still prints an error");
        expect(text).not.toContain("buys nothing");
        expect(text).toContain("2>/tmp/err | wc -l; cat /tmp/err");
        expect(text).toContain('[ -d "$p" ] && ls "$p" | wc -l || echo "absent: $p"');
        expect(text).toContain("your command, corrected:\nls ~/Downloads/*.har | wc -l");
    });
});
