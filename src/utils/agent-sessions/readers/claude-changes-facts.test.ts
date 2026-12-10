import { expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { auditClaudeFacts } from "./claude-changes-audit";
import { advanceClaudeFacts, sessionFacts } from "./claude-changes-facts";
import { CLAUDE_FACTS_VERSION, loadClaudeFacts, saveClaudeFacts } from "./claude-changes-facts-store";
import {
    claudeFixture,
    claudeFixtureNames,
    createFile,
    jsonl,
    prompt,
    result,
    use,
} from "./fixtures/changes/claude-sessions";

for (const name of claudeFixtureNames) {
    it(`agrees with the full parser's change facts for ${name}`, () => {
        const { transcript } = claudeFixture(name);
        if (!transcript) {
            throw new Error("missing Claude fixture");
        }
        expect(auditClaudeFacts(transcript)).toEqual({
            ledger: true,
            positions: true,
            checkpoints: true,
            writers: true,
            cwds: true,
            editedDirs: true,
            shellCalls: true,
            calls: true,
        });
    });
}

it("audits the last tool_use offset when a call id repeats", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    const prefix = `${jsonl([prompt("p1", "café", 1), use("again", "Bash", { command: "pwd" }, 2)])}\n`;
    const tail = jsonl([use("again", "Bash", { command: "ls" }, 3), result("p1", "again", 4)]);
    writeFileSync(transcript, `${prefix}${tail}\n`);

    expect(advanceClaudeFacts(transcript, true).state.calls.get("again")?.offset).toBe(Buffer.byteLength(prefix));
    expect(auditClaudeFacts(transcript).positions).toBe(true);
});

it("indexes direct and indirect heredoc writers, then resumes or rebuilds on a rewrite", () => {
    const { transcript } = claudeFixture("heredoc");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    const original = advanceClaudeFacts(transcript, true);
    const facts = sessionFacts(new Map([[transcript, original]]));
    expect(facts.writersOf("/work/acme/gen.sh").map((w) => w.callId)).toContain("generate");
    // A run of a script this session wrote reads the script's own heredocs: it writes those paths and no other.
    expect(facts.writersOf("/work/acme/out.txt").map((w) => w.callId)).toContain("run-gen");
    expect(facts.writersOf("/work/acme/other.txt").map((w) => w.callId)).toContain("run-written");
    expect(facts.writersOf("/any/target")).toEqual([]);
    appendFileSync(
        transcript,
        `${jsonl([prompt("p9", "", 90), ...createFile("p9", "last", "/work/acme/last", 91)])}\n`
    );
    const grown = advanceClaudeFacts(transcript, true, original);
    expect(grown.state.ledger.size).toBe(9);
    writeFileSync(transcript, `${jsonl([prompt("replacement", "", 100)])}\n`);
    expect([...advanceClaudeFacts(transcript, true, grown).state.ledger.keys()]).toEqual(["replacement"]);
});

it("resumes an unfinished line and defers a valid record missing only its newline", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    const old = advanceClaudeFacts(transcript, true);
    const record = jsonl([prompt("after", "příliš", 95)]);
    const split = record.length - 3;
    appendFileSync(transcript, record.slice(0, split));
    const partial = advanceClaudeFacts(transcript, true, old);
    expect(partial.state.ledger.has("after")).toBe(false);
    appendFileSync(transcript, record.slice(split));
    expect(() => advanceClaudeFacts(transcript, true, partial)).toThrow("without its newline");
    appendFileSync(transcript, "\n");
    expect(advanceClaudeFacts(transcript, true, partial).state.ledger.has("after")).toBe(true);
});

it("indexes invoked scripts and their indirect writes without treating mentions as writers", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    writeFileSync(
        transcript,
        `${jsonl([
            prompt("p1", "", 1),
            ...createFile("p1", "seed", "/work/acme/seed.sh", 2, "cat > child.sh <<'OUT'\ncat > a <<'IN'\nx\nIN\nOUT"),
            use("mention", "Bash", { command: `echo seed.sh ${"x".repeat(4096)}` }, 4),
            use("invoke", "Bash", { command: "bash seed.sh" }, 5),
            use("child", "Bash", { command: "bash child.sh" }, 6),
        ])}\n`
    );
    const facts = sessionFacts(new Map([[transcript, advanceClaudeFacts(transcript, true)]]));
    // seed.sh only writes child.sh; the heredoc of `a` runs when child.sh runs.
    expect(facts.writersOf("/work/acme/a").map((writer) => writer.callId)).toEqual(["child"]);
    expect(facts.writersOf("/work/acme/child.sh").map((writer) => writer.callId)).toEqual(["invoke"]);
});

/** A REPL script's shell call, as Claude Code records it: a virtual assistant record with a `repl_` id. */
function replShell(id: string, command: string, seconds: number, cwd: string | null = "/work/acme") {
    const line = use(id, "Bash", { command }, seconds);
    return { ...line, isVirtual: true, cwd: cwd ?? undefined };
}

it("attributes the shell calls of a REPL script to the paths its scripts write", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    writeFileSync(
        transcript,
        `${jsonl([
            prompt("p1", "", 1),
            replShell("repl_write", "cd /work/acme && cat > /tmp/s.sh <<'EOF'\ncat > out.txt <<'IN'\nx\nIN\nEOF", 2),
            replShell("repl_run", "cd /work/acme && bash /tmp/s.sh", 3),
            replShell("repl_repo", "bash scripts/deploy.sh", 4),
            replShell("repl_rooted", "cat > rel.txt <<'EOF'\nx\nEOF", 5, null),
        ])}\n`
    );
    const facts = sessionFacts(new Map([[transcript, advanceClaudeFacts(transcript, true)]]));
    expect(facts.writersOf("/work/acme/out.txt").map((w) => [w.callId, w.wildcard])).toEqual([
        ["repl_run", false],
        ["repl_rooted", true],
    ]);
    // A script the session never wrote gives no path a text; a cwd-less heredoc can be anywhere.
    expect(facts.writersOf("/elsewhere").map((w) => w.callId)).toEqual(["repl_rooted"]);
});

it("keeps a run a wildcard when another file, a failed Write or an earlier wildcard decides its script", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    writeFileSync(
        transcript,
        `${jsonl([
            prompt("p1", "", 1),
            ...createFile("p1", "good", "/work/acme/good.sh", 2, "cat > g <<'E'\nx\nE"),
            use("bad", "Write", { file_path: "/work/acme/bad.sh", content: "cat > b <<'E'\nx\nE" }, 4),
            result("p1", "bad", 5, { isError: true }),
            use("run-bad", "Bash", { command: "bash bad.sh" }, 6),
            use("unknown", "Bash", { command: "bash /work/acme/sub.sh" }, 7),
            use("run-good", "Bash", { command: "bash good.sh" }, 8),
        ])}\n`
    );
    const sub = `${dirname(transcript)}/sub.jsonl`;
    writeFileSync(sub, `${jsonl(createFile("p1", "sub-write", "/work/acme/sub.sh", 3, "cat > s <<'E'\nx\nE"))}\n`);
    const facts = sessionFacts(
        new Map([
            [transcript, advanceClaudeFacts(transcript, true)],
            [sub, advanceClaudeFacts(sub, false)],
        ])
    );
    const wildcards = facts.writersOf("/elsewhere").map((w) => w.callId);
    expect(wildcards).toEqual(["run-bad", "unknown", "run-good"]);
});

it("reads a run of a script the session edited with the text its Edit result gives, and keeps an unknown one a wildcard", () => {
    const { transcript } = claudeFixture("basic");
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    const edit = (id: string, file: string, seconds: number) =>
        use(
            id,
            "Edit",
            { file_path: `/work/acme/${file}`, old_string: "echo hi", new_string: "cat > made.txt <<'E'\nx\nE" },
            seconds
        );
    writeFileSync(
        transcript,
        `${jsonl([
            prompt("p1", "", 1),
            edit("edit", "hook", 2),
            result("p1", "edit", 3, { toolUseResult: { originalFile: "#!/bin/sh\necho hi\n" } }),
            use("run", "Bash", { command: "bash /work/acme/hook" }, 4),
            // Run before the Edit's result: the text it ran is not known yet.
            edit("edit-early", "early", 5),
            use("run-early", "Bash", { command: "bash /work/acme/early" }, 6),
            result("p1", "edit-early", 7, { toolUseResult: { originalFile: "echo hi\n" } }),
            // Claude echoes no original text for a large file, and a failed Edit changed nothing.
            edit("edit-big", "big.sh", 8),
            result("p1", "edit-big", 9, { toolUseResult: { originalFile: null } }),
            use("run-big", "Bash", { command: "bash /work/acme/big.sh" }, 10),
            edit("edit-bad", "bad", 11),
            result("p1", "edit-bad", 12, { isError: true, toolUseResult: { originalFile: "echo hi\n" } }),
            use("run-bad", "Bash", { command: "bash /work/acme/bad" }, 13),
        ])}\n`
    );
    const folded = advanceClaudeFacts(transcript, true);
    const facts = sessionFacts(new Map([[transcript, folded]]));
    expect(facts.writersOf("/work/acme/made.txt").map((w) => [w.callId, w.wildcard])).toEqual([
        ["run", false],
        ["run-early", true],
        ["run-big", true],
        ["run-bad", true],
    ]);
    expect(folded.state.edits.size).toBe(0);
    expect(auditClaudeFacts(transcript).writers).toBe(true);
});

it("migrates version 1 facts by rebuilding them, and saves the current version", async () => {
    const f = claudeFixture("basic");
    const transcript = f.transcript;
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: f.home, GENESIS_TOOLS_CHANGES_READ_ONLY: undefined }, () => {
        const path = toolDataDir("agents", "changes-facts", "claude", `${f.session}.json`);
        mkdirSync(dirname(path), { recursive: true });
        const old = { ino: 1, consumed: 10, mark: "m", facts: { calls: [{ id: "x", wildcard: true }] } };
        writeFileSync(path, SafeJSON.stringify({ version: 1, files: { [transcript]: old } }, { strict: true }));
        expect(loadClaudeFacts(f.session).size).toBe(0);

        saveClaudeFacts(f.session, new Map([[transcript, advanceClaudeFacts(transcript, true)]]));
        const saved = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        expect(saved.version).toBe(CLAUDE_FACTS_VERSION);
        expect(loadClaudeFacts(f.session).get(transcript)?.state.texts).toBeInstanceOf(Map);
    });
});

it("saves the facts as ASCII, so a non-ASCII path or script text reads back as the same one-byte string", async () => {
    const f = claudeFixture("basic");
    const transcript = f.transcript;
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    writeFileSync(
        transcript,
        `${jsonl([prompt("p1", "", 1), ...createFile("p1", "café", "/work/acme/café.sh", 2, "echo naïve 🚀")])}\n`
    );
    const folds = new Map([[transcript, advanceClaudeFacts(transcript, true)]]);
    await env.testing.withOverrides({ GENESIS_TOOLS_HOME: f.home, GENESIS_TOOLS_CHANGES_READ_ONLY: undefined }, () => {
        saveClaudeFacts(f.session, folds);
        const bytes = readFileSync(toolDataDir("agents", "changes-facts", "claude", `${f.session}.json`));
        expect(bytes.some((byte) => byte > 127)).toBe(false);
        expect(loadClaudeFacts(f.session).get(transcript)?.state.texts.get("/work/acme/café.sh")?.text).toBe(
            "echo naïve 🚀"
        );
    });
});

it("saves no Claude facts under GENESIS_TOOLS_CHANGES_READ_ONLY, and saves them without it", async () => {
    const f = claudeFixture("basic");
    const transcript = f.transcript;
    if (!transcript) {
        throw new Error("missing Claude fixture");
    }
    const folds = new Map([[transcript, advanceClaudeFacts(transcript, true)]]);
    // Records only: saveClaudeFacts swallows a failed write, so a throwing spy would also hide the normal save.
    const write = spyOn(atomicWriteIo, "writeSync");
    try {
        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: f.home, GENESIS_TOOLS_CHANGES_READ_ONLY: "1" }, () => {
            saveClaudeFacts(f.session, folds);
            expect(write).not.toHaveBeenCalled();
            expect(loadClaudeFacts(f.session).size).toBe(0);
        });
        await env.testing.withOverrides(
            { GENESIS_TOOLS_HOME: f.home, GENESIS_TOOLS_CHANGES_READ_ONLY: undefined },
            () => {
                saveClaudeFacts(f.session, folds);
                expect(write).toHaveBeenCalled();
                expect(loadClaudeFacts(f.session).get(transcript)?.consumed).toBe(folds.get(transcript)?.consumed);
            }
        );
    } finally {
        write.mockRestore();
    }
});
