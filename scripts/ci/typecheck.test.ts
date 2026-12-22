import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    type Changes,
    changedSince,
    keepPassedProgram,
    type Project,
    passedProgram,
    programFiles,
    programKey,
    readState,
    reasonToRun,
} from "./typecheck";

const PROJECTS: Project[] = [
    { name: "root", tsconfig: "tsconfig.json" },
    { name: "ui", tsconfig: "src/app/ui/tsconfig.json" },
];

const key = programKey;
const programs = new Map<string, Set<string> | null>([
    ["root", new Set(["src/utils/date.ts", "src/app/index.ts"].map(key))],
    ["ui", new Set(["src/app/ui/Page.tsx", "src/utils/date.ts"].map(key))],
]);

function reasons(changes: Changes, known = programs): Array<string | null> {
    return PROJECTS.map((project) => reasonToRun({ project, changes, programs: known }));
}

describe("reasonToRun", () => {
    it("runs every project a changed file is part of, and skips the others", () => {
        expect(reasons({ files: ["src/utils/date.ts"], added: [] })).toEqual(["in its program", "in its program"]);
        expect(reasons({ files: ["src/app/ui/Page.tsx"], added: [] })).toEqual([null, "in its program"]);
        expect(reasons({ files: ["README.md", "src/macos/App.swift"], added: [] })).toEqual([null, null]);
    });

    it("finds a changed file in a worktree under /tmp, whichever of its two paths the build info holds", () => {
        const dir = mkdtempSync(join(tmpdir(), "typecheck-program-"));
        const buildInfo = join(dir, "root.tsbuildinfo");
        for (const [stored, asked] of [
            ["/tmp/work/src/a.ts", "/private/tmp/work/src/a.ts"],
            ["/private/tmp/work/src/a.ts", "/tmp/work/src/a.ts"],
        ]) {
            writeFileSync(buildInfo, SafeJSON.stringify({ fileNames: [stored] }));
            const known = new Map([["root", programFiles(buildInfo)]]);
            expect(reasonToRun({ project: PROJECTS[0], changes: { files: [asked], added: [] }, programs: known })).toBe(
                "in its program"
            );
        }
    });
    it("runs everything for shared config, and a project with no build info", () => {
        expect(reasons({ files: ["bun.lock"], added: [] })).toEqual(["shared config", "shared config"]);
        expect(reasons({ files: ["src/app/ui/tsconfig.json"], added: [] })).toEqual(["shared config", "shared config"]);
        const partial = new Map(programs);
        partial.set("ui", null);
        expect(reasons({ files: [], added: [] }, partial)).toEqual([null, "no build info"]);
    });

    it("runs everything for an added TypeScript file no program knows, but not for an added doc", () => {
        expect(reasons({ files: ["src/app/lib/new.ts"], added: ["src/app/lib/new.ts"] })).toEqual([
            "new file",
            "new file",
        ]);
        expect(reasons({ files: ["docs/new.md"], added: ["docs/new.md"] })).toEqual([null, null]);
        expect(reasons({ files: ["src/utils/new.js"], added: ["src/utils/new.js"] })).toEqual(["new file", "new file"]);
    });

    it("runs a project for an added file another project's cache already holds, since its own may take it too", () => {
        const rootSawIt = new Map(programs);
        rootSawIt.set("root", new Set([...(programs.get("root") ?? []), key("src/app/ui/new.ts")]));
        expect(reasons({ files: ["src/app/ui/new.ts"], added: ["src/app/ui/new.ts"] }, rootSawIt)).toEqual([
            "in its program",
            "new file",
        ]);
    });

    it("a deleted file still counts for the programs that held it", () => {
        expect(reasons({ files: ["src/app/index.ts"], added: [] })).toEqual(["in its program", null]);
    });
});

describe("build info and the CI step", () => {
    it("an unreadable state.json or build info counts as nothing known instead of crashing every later run", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-typecheck-cut-"));
        writeFileSync(join(dir, "state.json"), '{"passed":{"root":{"sha":"ab');
        writeFileSync(join(dir, "root.tsbuildinfo"), '{"fileNames":["a.ts"');
        expect(readState(dir)).toEqual({ passed: {} });
        expect(programFiles(join(dir, "root.tsbuildinfo"))).toBeNull();
    });

    it("selection reads the program of the last pass, not a failing run's rewritten build info", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-typecheck-passed-"));
        const root = PROJECTS[0];
        const buildInfo = join(dir, "root.tsbuildinfo");
        writeFileSync(buildInfo, buildInfoText(["src/page.ts", "src/shared.ts"]));
        keepPassedProgram(dir, root);
        // A failing run drops the import of shared.ts and rewrites the build info.
        writeFileSync(buildInfo, buildInfoText(["src/page.ts"]));
        const known = new Map([["root", passedProgram(dir, root)]]);
        expect(
            reasonToRun({ project: root, changes: { files: [join(dir, "src/shared.ts")], added: [] }, programs: known })
        ).toBe("in its program");
        // A pass with no build info to copy forgets the older list instead of pairing it with the new pass.
        writeFileSync(buildInfo, "{");
        keepPassedProgram(dir, root);
        expect(passedProgram(dir, root)).toBeNull();
    });

    it("changedSince reads paths Git would quote (non-ASCII, tab, quote) as the real file names", () => {
        const repo = mkdtempSync(join(tmpdir(), "gt-typecheck-quoted-"));
        const run = (...args: string[]) => {
            const proc = Bun.spawnSync(["git", "-c", "core.quotePath=true", ...args], {
                cwd: repo,
                env: process.env,
                stderr: "pipe",
            });
            expect({ args, code: proc.exitCode, stderr: proc.stderr.toString() }).toMatchObject({ code: 0 });
        };
        const names = ["src/app/café.ts", 'src/app/say "hi".ts', "src/app/tab\there.ts"];
        mkdirSync(join(repo, "src/app"), { recursive: true });
        for (const name of names) {
            writeFileSync(join(repo, name), "export const a = 1;\n");
        }
        run("init", "-q");
        run("add", ".");
        run("-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "fixture");
        for (const name of names) {
            writeFileSync(join(repo, name), "export const a = 2;\n");
        }
        writeFileSync(join(repo, "src/app/nové.ts"), "export const b = 1;\n");

        const previous = process.env.GIT_CONFIG_PARAMETERS;
        // Git's default, whatever this machine's own config says: line output would print "src/app/caf\303\251.ts".
        process.env.GIT_CONFIG_PARAMETERS = "'core.quotepath=true'";
        try {
            const changes = changedSince("HEAD", repo);
            expect([...(changes?.files ?? [])].sort()).toEqual([...names, "src/app/nové.ts"].sort());
            expect(changes?.added).toEqual(["src/app/nové.ts"]);
        } finally {
            if (previous === undefined) {
                delete process.env.GIT_CONFIG_PARAMETERS;
            } else {
                process.env.GIT_CONFIG_PARAMETERS = previous;
            }
        }
    });

    it("defaults CI to core projects and reserves dashboard and tool-command checks for manual runs", () => {
        const workflow = readFileSync(resolve(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8");
        type Step = { name: string; if?: string; env?: Record<string, string> };
        const { on, jobs } = Bun.YAML.parse(workflow) as {
            on: { workflow_dispatch: { inputs: Record<string, { default: boolean }> } };
            jobs: { checks: { steps: Step[] } };
        };
        expect(on.workflow_dispatch.inputs.dashboards.default).toBe(false);
        expect(on.workflow_dispatch.inputs.tool_command_guard.default).toBe(false);
        const steps = new Map(jobs.checks.steps.map((entry) => [entry.name, entry]));
        expect(steps.get("TypeScript check")?.env?.TYPECHECK_SCOPE).toContain(
            "github.event_name == 'workflow_dispatch' && inputs.dashboards && '--all' || '--core-only'"
        );
        expect(steps.get("Dashboard smoke")?.if).toBe("github.event_name == 'workflow_dispatch' && inputs.dashboards");
        expect(steps.get("Tool command reference guard")?.if).toBe(
            "github.event_name == 'workflow_dispatch' && inputs.tool_command_guard"
        );
        const step = workflow.slice(workflow.indexOf("- name: TypeScript check\n"));
        const run = /\n\s+run: (.+)/.exec(step)?.[1] ?? "";
        expect(run).toStartWith("bun scripts/ci/typecheck.ts");
        const argv = (base: string, scope = "--core-only") =>
            Bun.spawnSync(["bash", "-c", run.replace("bun scripts/ci/typecheck.ts", "printf '[%s]'")], {
                env: { ...process.env, TYPECHECK_BASE: base, TYPECHECK_SCOPE: scope },
            }).stdout.toString();
        expect(argv("")).toBe("[--core-only]");
        expect(argv("abc123")).toBe("[--core-only][--base][abc123]");
        expect(argv("", "--all")).toBe("[--all]");
    });
});

function buildInfoText(fileNames: string[]): string {
    return SafeJSON.stringify({ fileNames });
}

it("rejects failed compiler probes without usable file diagnostics", async () => {
    const { compilerProbeUsable } = await import("./harness-extensibility");
    expect(compilerProbeUsable({ status: 127, out: "tsgo: command not found" })).toBe(false);
    expect(compilerProbeUsable({ status: 1, out: "error TS18003: No inputs were found" })).toBe(false);
    expect(compilerProbeUsable({ status: 1, out: "src/test.ts(1,2): error TS2322: incompatible" })).toBe(true);
    expect(compilerProbeUsable({ status: 0, out: "" })).toBe(false);
});
