import { heapStats } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { skip } from "@genesiscz/utils/test/skip";
import { clipResult } from "./ai/transcripts/types";
import {
    clipOneLine,
    escapeShellArg,
    fuzzyFind,
    fuzzyMatch,
    matchGlob,
    probeCooccurrence,
    removeDiacritics,
    repeatsWords,
    sanitizeOutput,
    sliceWhole,
    slugify,
    snippetAround,
    stripAnsi,
    truncateText,
} from "./string";
import { promptVariables, renderPrompt } from "./template";

describe("kept previews of long texts", () => {
    it("do not keep the long texts alive (truncateText, clipResult)", () => {
        const heapMb = () => {
            Bun.gc(true);
            return heapStats().heapSize / 1048576;
        };
        const before = heapMb();
        const kept: string[] = [];
        for (let i = 0; i < 60; i++) {
            const long = `${i}${"x".repeat(1_000_000)}`;
            kept.push(truncateText(long, 200), clipResult(long, 200));
        }

        // A slice that points into its source would hold the 60 MB of sources; copies hold ~24 KB.
        expect(heapMb() - before).toBeLessThan(20);
        expect(kept[2]).toStartWith("1x");
        expect(kept[3]).toEndWith("…");
    });
});

describe("slugify", () => {
    it("replaces spaces and special chars with dashes", () => {
        expect(slugify("Hello World")).toBe("Hello-World");
        expect(slugify("hello@world#test")).toBe("hello-world-test");
    });

    it("removes diacritics", () => {
        expect(slugify("café")).toBe("cafe");
    });

    it("trims leading and trailing dashes", () => {
        expect(slugify("--hello--")).toBe("hello");
        expect(slugify("@hello@")).toBe("hello");
    });

    it("limits to 50 characters", () => {
        expect(slugify("a".repeat(60)).length).toBe(50);
    });

    it("returns empty string for empty input", () => {
        expect(slugify("")).toBe("");
    });

    it("returns empty string for all special chars", () => {
        expect(slugify("@#$%")).toBe("");
    });
});

describe("stripAnsi", () => {
    it("strips color codes", () => {
        expect(stripAnsi("\u001b[31mred\u001b[0m")).toBe("red");
    });

    it("strips bold/underline codes", () => {
        expect(stripAnsi("\u001b[1mbold\u001b[22m")).toBe("bold");
    });

    it("returns plain string unchanged", () => {
        expect(stripAnsi("hello")).toBe("hello");
    });

    it("handles empty string", () => {
        expect(stripAnsi("")).toBe("");
    });

    it("handles nested codes", () => {
        expect(stripAnsi("\u001b[1m\u001b[31mbold red\u001b[0m")).toBe("bold red");
    });

    it("strips DEC private mode sequences", () => {
        expect(stripAnsi("\u001b[?25lhidden\u001b[?25h")).toBe("hidden");
    });

    it("strips erase-line CSI sequences", () => {
        expect(stripAnsi("\u001b[2Kcleared")).toBe("cleared");
    });
});

describe.skipIf(skip.onWindows)("escapeShellArg (Unix)", () => {
    it("wraps in single quotes", () => {
        expect(escapeShellArg("hello")).toBe("'hello'");
    });

    it("escapes single quotes within the string", () => {
        expect(escapeShellArg("it's")).toBe("'it'\"'\"'s'");
    });

    it("handles empty string", () => {
        expect(escapeShellArg("")).toBe("''");
    });

    it("passes through special characters safely inside single quotes", () => {
        expect(escapeShellArg("foo & bar")).toBe("'foo & bar'");
        expect(escapeShellArg("$HOME")).toBe("'$HOME'");
        expect(escapeShellArg("a;b")).toBe("'a;b'");
        expect(escapeShellArg("hello\nworld")).toBe("'hello\nworld'");
    });

    it("handles paths with spaces", () => {
        expect(escapeShellArg("/Users/John Doe/file.txt")).toBe("'/Users/John Doe/file.txt'");
    });

    it("handles glob patterns", () => {
        expect(escapeShellArg("*.ts")).toBe("'*.ts'");
        expect(escapeShellArg("src/**/*.tsx")).toBe("'src/**/*.tsx'");
    });

    it("sh reads each value back as one word, the same word the '\\'' spelling gives", () => {
        // The hub's worktree restore command used the '\'' spelling before it moved to escapeShellArg.
        const backslashSpelling = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
        const values = ["plain", "it's", "a'b'c", "''", "/tmp/My Repo's/wt-1", "$HOME `x` \\n", "line\nbreak"];
        const words = values.flatMap((value) => [escapeShellArg(value), backslashSpelling(value)]).join(" ");
        const result = Bun.spawnSync(["sh", "-c", `printf '%s\\0' ${words}`], { env: process.env });

        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString().split("\0").slice(0, -1)).toEqual(values.flatMap((value) => [value, value]));
    });
});

describe("escapeShellArg (Windows — cross-spawn compatible)", () => {
    const originalPlatform = process.platform;

    beforeEach(() => {
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    });

    afterEach(() => {
        Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    });

    // Phase 1: CommandLineToArgvW quoting
    it("wraps in ^-escaped double quotes", () => {
        expect(escapeShellArg("hello")).toBe('^"hello^"');
    });

    it("handles empty string", () => {
        expect(escapeShellArg("")).toBe('^"^"');
    });

    it("escapes double quotes for CommandLineToArgvW", () => {
        expect(escapeShellArg('say "hi"')).toBe('^"say^ \\^"hi\\^"^"');
    });

    it("doubles trailing backslashes to prevent escaping the closing quote", () => {
        expect(escapeShellArg("C:\\path\\")).toBe('^"C:\\path\\\\^"');
    });

    it("doubles backslashes that immediately precede a double quote", () => {
        expect(escapeShellArg('a\\"b')).toBe('^"a\\\\\\^"b^"');
    });

    it("leaves mid-string backslashes alone when not before a quote", () => {
        expect(escapeShellArg("C:\\Users\\Martin")).toBe('^"C:\\Users\\Martin^"');
    });

    // Phase 2: cmd.exe metacharacter escaping
    it("escapes % with ^ to prevent cmd.exe variable expansion", () => {
        expect(escapeShellArg("100%")).toBe('^"100^%^"');
        expect(escapeShellArg("%PATH%")).toBe('^"^%PATH^%^"');
    });

    it("escapes & and | to prevent command chaining", () => {
        expect(escapeShellArg("foo & bar")).toBe('^"foo^ ^&^ bar^"');
        expect(escapeShellArg("foo | bar")).toBe('^"foo^ ^|^ bar^"');
    });

    it("handles paths with spaces (space is ^-escaped)", () => {
        expect(escapeShellArg("C:\\Program Files\\app")).toBe('^"C:\\Program^ Files\\app^"');
    });

    it("escapes glob metacharacters * and ?", () => {
        expect(escapeShellArg("*.ts")).toBe('^"^*.ts^"');
        expect(escapeShellArg("src\\**\\*.tsx")).toBe('^"src\\^*^*\\^*.tsx^"');
    });
});

describe("removeDiacritics", () => {
    it("removes accented characters", () => {
        expect(removeDiacritics("café")).toBe("cafe");
        expect(removeDiacritics("éèê")).toBe("eee");
    });

    it("returns plain strings unchanged", () => {
        expect(removeDiacritics("hello")).toBe("hello");
    });

    it("passes through non-latin characters", () => {
        expect(removeDiacritics("你好")).toBe("你好");
    });

    it("handles empty string", () => {
        expect(removeDiacritics("")).toBe("");
    });
});

describe("snippetAround", () => {
    it("keeps short text and centres long text on the match", () => {
        expect(snippetAround("  a   short\nline ", "short")).toBe("a short line");
        const long = `${"x".repeat(300)} needle here ${"y".repeat(300)}`;
        const cut = snippetAround(long, "needle", 60);
        expect(cut).toContain("needle here");
        expect(cut.startsWith("…")).toBe(true);
        expect(cut.endsWith("…")).toBe(true);
    });
});

describe("template (promptVariables, renderPrompt)", () => {
    it("each variable once, in the order it first appears, spaces inside the braces allowed", () => {
        expect(promptVariables("Fix {{pr}} on {{ branch }}, then {{pr}} again and {{file.path}}")).toEqual([
            "pr",
            "branch",
            "file.path",
        ]);
        expect(promptVariables("no variables {here}")).toEqual([]);
    });

    it("render fills what it has and reports the rest, which stays as written", () => {
        expect(renderPrompt("Rebase {{branch}} onto {{base}}", { branch: "feat/x" })).toEqual({
            text: "Rebase feat/x onto {{base}}",
            missing: ["base"],
        });
        expect(renderPrompt("{{a}}", { a: "" }).missing).toEqual(["a"]);
    });

    it("an inherited property such as constructor is a missing variable, not a value", () => {
        expect(renderPrompt("{{constructor}} {{toString}}", {})).toEqual({
            text: "{{constructor}} {{toString}}",
            missing: ["constructor", "toString"],
        });
        expect(renderPrompt("{{constructor}}", { constructor: "set" }).text).toBe("set");
    });
});

describe("truncateText", () => {
    it("returns text unchanged when within limit", () => {
        expect(truncateText("hello", 10)).toBe("hello");
    });

    it("truncates with ellipsis when exceeding limit", () => {
        expect(truncateText("hello world", 8)).toBe("hello...");
    });

    it("returns exact-length text unchanged", () => {
        expect(truncateText("hello", 5)).toBe("hello");
    });

    it("handles maxLength <= 3 without ellipsis", () => {
        expect(truncateText("hello", 3)).toBe("hel");
        expect(truncateText("hello", 1)).toBe("h");
    });

    it("uses default maxLength of 100", () => {
        const text = "a".repeat(101);
        expect(truncateText(text)).toBe(`${"a".repeat(97)}...`);
    });

    it("handles empty string", () => {
        expect(truncateText("", 10)).toBe("");
    });
});

describe("sanitizeOutput", () => {
    it("removes control characters", () => {
        expect(sanitizeOutput("hello\u0000world")).toBe("helloworld");
        expect(sanitizeOutput("tab\there")).toBe("tabhere");
    });

    it("strips ANSI codes when removeANSI is true", () => {
        expect(sanitizeOutput("\u001b[31mred\u001b[0m", true)).toBe("red");
    });

    it("handles empty string", () => {
        expect(sanitizeOutput("")).toBe("");
    });
});

describe("matchGlob", () => {
    it("matches exact string", () => {
        expect(matchGlob("hello", "hello")).toBe(true);
    });

    it("matches with wildcard", () => {
        expect(matchGlob("hello world", "hello*")).toBe(true);
        expect(matchGlob("hello world", "*world")).toBe(true);
        expect(matchGlob("hello world", "*lo wo*")).toBe(true);
    });

    it("is case insensitive", () => {
        expect(matchGlob("Hello", "hello")).toBe(true);
    });

    it("handles special regex characters in pattern", () => {
        expect(matchGlob("file.ts", "file.ts")).toBe(true);
        expect(matchGlob("file(1).ts", "file(1).ts")).toBe(true);
    });

    it("returns false for non-matching", () => {
        expect(matchGlob("hello", "world")).toBe(false);
    });
});

describe("fuzzyMatch", () => {
    it("returns 0 for exact match (case insensitive)", () => {
        expect(fuzzyMatch("hello", "hello")).toBe(0);
        expect(fuzzyMatch("Hello", "hello")).toBe(0);
    });

    it("returns 1 for startsWith match", () => {
        expect(fuzzyMatch("hel", "hello")).toBe(1);
    });

    it("returns 2 for includes match", () => {
        expect(fuzzyMatch("ell", "hello")).toBe(2);
    });

    it("returns 3+ for subsequence match with gaps", () => {
        expect(fuzzyMatch("hlo", "hello")).toBeGreaterThanOrEqual(3);
    });

    it("returns -1 for no match", () => {
        expect(fuzzyMatch("xyz", "hello")).toBe(-1);
    });
});

describe("fuzzyFind", () => {
    it("returns best match", () => {
        expect(fuzzyFind("hel", ["world", "hello", "help"])).toBe("hello");
    });

    it("returns null when no match", () => {
        expect(fuzzyFind("xyz", ["hello", "world"])).toBeNull();
    });

    it("returns null for empty candidates", () => {
        expect(fuzzyFind("hello", [])).toBeNull();
    });

    it("prefers exact match over partial", () => {
        expect(fuzzyFind("hello", ["hello world", "hello"])).toBe("hello");
    });
});

describe("probeCooccurrence", () => {
    it("matches when all secondaries appear in ONE primary window", () => {
        const source = `${"x".repeat(100)}skipSlashCommands:!0,foo:1}),Jn("cron_fire")${"y".repeat(100)}`;
        const r = probeCooccurrence({ source, primary: /"cron_fire"/, secondary: [/skipSlashCommands/] });
        expect(r.matched).toBe(true);
        expect(r.windows.length).toBe(1);
    });

    it("does not match when the secondary is outside the window", () => {
        const source = `skipSlashCommands${"x".repeat(2000)}"cron_fire"`;
        const r = probeCooccurrence({
            source,
            primary: /"cron_fire"/,
            secondary: [/skipSlashCommands/],
            before: 800,
            after: 200,
        });
        expect(r.matched).toBe(false);
    });

    it("requires ALL secondaries in the SAME window", () => {
        const source = `alpha "cron_fire" ${"x".repeat(3000)} beta "cron_fire"`;
        const r = probeCooccurrence({ source, primary: /"cron_fire"/, secondary: [/alpha/, /beta/] });
        expect(r.matched).toBe(false);
    });
});

describe("sliceWhole", () => {
    it("drops a high surrogate the cut would leave at the end", () => {
        expect(sliceWhole("ab🧹cd", 3)).toBe("ab");
        expect(sliceWhole("ab🧹cd", 4)).toBe("ab🧹");
    });

    it("is plain slice otherwise", () => {
        expect(sliceWhole("abcdef", 3)).toBe("abc");
        expect(sliceWhole("abc", 10)).toBe("abc");
        expect(sliceWhole("abc", 0)).toBe("");
    });

    it("keeps truncateText from splitting an emoji", () => {
        expect(truncateText("abcd🧹efgh", 8)).toBe("abcd...");
    });

    it("clips one line to at most max characters, and to nothing for a max of zero or less", () => {
        expect(clipOneLine("a  b\nc", 10)).toBe("a b c");
        expect(clipOneLine("abcdef", 4)).toBe("abc…");
        expect(clipOneLine("abcdef", 0)).toBe("");
        expect(clipOneLine("abcdef", -3)).toBe("");
    });

    it("sees that a title repeats a message: four words in a row, or all of a shorter one", () => {
        const message = "Petr to the owner: Přines prosím ty klíče od sklepa, ať to stihneme.";

        for (const title of ["Přines prosím ty klíče", "Dnes prines prosim ty klice Petrovi", "Klíče od sklepa!"]) {
            expect([title, repeatsWords(title, message)]).toEqual([title, true]);
        }

        for (const title of ["Vzít Petrovi klíče od sklepa", "Přinést klíče", "", "?"]) {
            expect([title, repeatsWords(title, message)]).toEqual([title, false]);
        }
    });
});
