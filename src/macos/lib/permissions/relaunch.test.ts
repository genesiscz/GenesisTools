function processRows(text: string): Array<{ pid: number; command: string }> {
    return text.split("\n").flatMap((line) => {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        return match ? [{ pid: Number(match[1]), command: match[2] }] : [];
    });
}

import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { parseRunningApplications } from "@genesiscz/utils/macos/launch-services";
import * as processes from "@genesiscz/utils/process/processes";
import { describeLinkRoute, holderArgs, linkHolderKind, linkRoute, linkRouteProblem } from "./links";
import {
    argvFromPs,
    captureRelaunch,
    faceHome,
    linkRelayOpenArgs,
    openEnvironment,
    parseFrontmostPid,
    planRelaunch,
    readFaceFrontWindows,
    readFaceRecords,
    readFaceWindows,
    readStoppedFaceRecords,
    relaunchCommands,
    relaunchPlan,
    relayStartedSince,
    restoredEnvironment,
    unrestorableMessage,
    type WindowFace,
    windowFaceKind,
    windowFacesFromPs,
    withoutHubActions,
} from "./relaunch";

const LAUNCHER = "/Users/alice/Applications/GenesisTools.app/Contents/MacOS/GenesisTools";

describe("windowFaceKind", () => {
    it("keeps the settings window, the hub, a review, the widget and the feature settings", () => {
        expect(windowFaceKind([])).toBe("settings");
        expect(windowFaceKind(["--window"])).toBe("settings");
        expect(windowFaceKind(["-psn_0_12345"])).toBe("settings");
        expect(windowFaceKind(["--hub", "--session", "abc"])).toBe("hub");
        expect(windowFaceKind(["--review", "--proposal", "/x/p.json"])).toBe("review");
        expect(windowFaceKind(["--widget", "--ensure-running"])).toBe("widget");
        expect(windowFaceKind(["--features", "--page", "general"])).toBe("features");
        // The face's old name, as a face started by an older build carries it.
        expect(windowFaceKind(["--clicky", "--page", "general"])).toBe("features");
        expect(windowFaceKind(["--recorder", "--edit", "/x/screen.mp4"])).toBe("recorder");
        expect(windowFaceKind(["--recorder", "--edit", "/x/screen.mp4", "--snapshot", "/tmp/r.png"])).toBeNull();

        for (const flag of ["--still", "--sheet", "--export", "--looks"]) {
            expect(windowFaceKind(["--recorder", flag, "/x/screen.mp4"])).toBeNull();
        }

        expect(windowFaceKind(["--meetings", "--sheet", "export"])).toBe("meetings");

        expect(windowFaceKind(["--meetings", "--meeting", "2026-11-05_10-00-sync"])).toBe("meetings");
        expect(windowFaceKind(["--meetings", "--snapshot", "/tmp/m.png"])).toBeNull();
    });

    it("brings the Meetings window back on the meeting it showed, behind the front window", () => {
        const face = { pid: 8, kind: "meetings" as const, argv: ["--meetings", "--meeting", "m1"], lossless: true };
        expect(relaunchPlan([face], null).map((step) => step.argv)).toEqual([
            ["--meetings", "--meeting", "m1", "--no-activate"],
        ]);
    });

    it("brings the recorder back as its menu bar item, behind the front window", () => {
        const face = {
            pid: 7,
            kind: "recorder" as const,
            argv: ["--recorder", "--edit", "/x/screen.mp4"],
            lossless: true,
        };
        const plan = relaunchPlan([face], null);
        expect(plan.map((step) => step.argv)).toEqual([["--recorder", "--no-activate"]]);
    });

    it("starts a missing recorder after install only when its part is linked, without focusing it", () => {
        const args = (faces: WindowFace[], parts: string[]) =>
            relaunchPlan(faces, null, parts).map((step) => step.argv);
        expect(args([], ["recorder"])).toEqual([["--recorder", "--no-activate"]]);
        expect(args([], ["widget"])).toEqual([]);
        const running: WindowFace = { pid: 7, kind: "recorder", argv: ["--recorder"], lossless: true };
        expect(args([running], ["recorder"])).toEqual([["--recorder", "--no-activate"]]);
    });

    it("skips short-lived faces, link routers and scripted runs", () => {
        expect(windowFaceKind(["--rpc", "{}"])).toBeNull();
        expect(windowFaceKind(["--notify"])).toBeNull();
        // The markdown viewer records its argv and keeps a link relay, but a rebuild leaves it closed.
        expect(windowFaceKind(["--markdown", "/x/notes.md"])).toBeNull();
        expect(windowFaceKind(["--mic"])).toBeNull();
        expect(windowFaceKind(["--capsule"])).toBeNull();
        expect(windowFaceKind(["https://example.org/"])).toBeNull();
        expect(windowFaceKind(["--review", "--repo", "/x", "--snapshot", "/tmp/a.png"])).toBeNull();
        expect(windowFaceKind(["--hub", "--bench", "/tmp/b.json"])).toBeNull();
        expect(windowFaceKind(["--clicky", "--page", "general", "--headless"])).toBeNull();
    });
});

describe("captureRelaunch", () => {
    it("starts a missing recorder only after a successful capture", () => {
        const capture = captureRelaunch({
            processes: [{ pid: 10, command: "/sbin/launchd", name: "launchd", zombie: false }],
            launcherPath: LAUNCHER,
            stalePids: [],
            parts: ["recorder"],
        });

        expect(capture.steps.map(({ kind, pid }) => ({ kind, pid }))).toEqual([{ kind: "recorder", pid: null }]);
        expect(capture.relay).toBe(true);
    });

    it("keeps Recorder closed if a live GenesisTools process has unreadable arguments", () => {
        const capture = captureRelaunch({
            processes: [
                { pid: 10, command: "/sbin/launchd", name: "launchd", zombie: false },
                { pid: 11, command: null, name: "GenesisTools", zombie: false },
            ],
            launcherPath: LAUNCHER,
            stalePids: [],
            parts: ["recorder"],
        });

        expect(capture.steps).toEqual([]);
        expect(capture.relay).toBe(false);
    });

    it("restores only a known relay after a failed capture, including when Recorder is installed", () => {
        const recorder = { pid: 41, command: `${LAUNCHER} --recorder`, name: "GenesisTools", zombie: false };
        const relay = { pid: 42, command: `${LAUNCHER} --link-relay`, name: "GenesisTools", zombie: false };
        const readEnvironment = spyOn(processes, "readProcessEnvironment").mockImplementation(() => {
            throw new Error("fixture capture failed");
        });

        try {
            for (const withRelay of [false, true]) {
                const listing = withRelay ? [recorder, relay] : [recorder];
                const capture = captureRelaunch({
                    processes: listing,
                    launcherPath: LAUNCHER,
                    stalePids: listing.map(({ pid }) => String(pid)),
                    parts: ["recorder"],
                });

                expect(capture.steps).toEqual([]);
                expect(capture.relay).toBe(withRelay);
            }
        } finally {
            readEnvironment.mockRestore();
        }
    });
});

describe("argvFromPs", () => {
    it("joins the words after a flag back into one value", () => {
        expect(argvFromPs("--review --repo /x/My Repo --scope branch")).toEqual([
            "--review",
            "--repo",
            "/x/My Repo",
            "--scope",
            "branch",
        ]);
    });

    it("keeps boolean flags apart", () => {
        expect(argvFromPs("--hub --no-activate --session s1")).toEqual(["--hub", "--no-activate", "--session", "s1"]);
        expect(argvFromPs("")).toEqual([]);
    });
});

describe("windowFacesFromPs", () => {
    const ps = [
        `  101 ${LAUNCHER} --review --proposal /Users/alice/.genesis-tools/review/proposals/my file.json`,
        `  102 ${LAUNCHER} --hub --session s1`,
        `  103 ${LAUNCHER} --rpc {}`,
        `  104 ${LAUNCHER}`,
        `  105 ${LAUNCHER} /usr/bin/env bun dev`,
        `  106 /bin/zsh -c something`,
    ].join("\n");

    it("takes the argv from a record that still spells the ps line", () => {
        const records = new Map([
            [101, ["--review", "--proposal", "/Users/alice/.genesis-tools/review/proposals/my file.json"]],
        ]);
        const faces = windowFacesFromPs({
            processes: processRows(ps),
            launcherPath: LAUNCHER,
            stalePids: new Set(["101", "102", "103", "104"]),
            records,
        });
        expect(faces).toEqual([
            {
                pid: 101,
                kind: "review",
                argv: ["--review", "--proposal", "/Users/alice/.genesis-tools/review/proposals/my file.json"],
                lossless: true,
            },
            { pid: 102, kind: "hub", argv: ["--hub", "--session", "s1"], lossless: false },
            { pid: 104, kind: "settings", argv: [], lossless: false },
        ]);
    });

    it("ignores a record of a reused pid and the pids the reap leaves alone", () => {
        const faces = windowFacesFromPs({
            processes: processRows(ps),
            launcherPath: LAUNCHER,
            stalePids: new Set(["102"]),
            records: new Map([[102, ["--review", "--repo", "/elsewhere"]]]),
        });
        expect(faces).toEqual([{ pid: 102, kind: "hub", argv: ["--hub", "--session", "s1"], lossless: false }]);
    });
    it("brings back every window of the one review process", () => {
        const proposal = "/Users/alice/.genesis-tools/review/proposals/my file.json";
        const faces = windowFacesFromPs({
            processes: processRows(ps),
            launcherPath: LAUNCHER,
            stalePids: new Set(["101"]),
            records: new Map([[101, ["--review", "--proposal", proposal]]]),
            windows: new Map([
                [
                    101,
                    [
                        ["--review", "--proposal", proposal],
                        ["--review", "--repo", "/work/shop"],
                    ],
                ],
            ]),
        });
        expect(faces).toEqual([
            { pid: 101, kind: "review", argv: ["--review", "--proposal", proposal], lossless: true },
            { pid: 101, kind: "review", argv: ["--review", "--repo", "/work/shop"], lossless: true },
        ]);
    });
});

describe("relaunchPlan", () => {
    const faces: WindowFace[] = [
        { pid: 1, kind: "review", argv: ["--review", "--repo", "/x", "--no-activate"], lossless: true },
        { pid: 2, kind: "hub", argv: ["--hub", "--session", "s1", "--resume"], lossless: true },
        { pid: 3, kind: "settings", argv: [], lossless: false },
    ];

    it("activates only the frontmost face, and starts it last", () => {
        expect(relaunchPlan(faces, 1)).toEqual([
            { pid: 2, kind: "hub", argv: ["--hub", "--session", "s1", "--resume", "--no-activate"], activate: false },
            { pid: 3, kind: "settings", argv: ["--window", "--no-activate"], activate: false },
            { pid: 1, kind: "review", argv: ["--review", "--repo", "/x"], activate: true },
        ]);
    });

    it("of the review process's windows, only the one that was in front activates, and it starts last", () => {
        const proposal = "/Users/alice/.genesis-tools/review/proposals/one.json";
        const reviews = windowFacesFromPs({
            processes: processRows(`101 ${LAUNCHER} --review --proposal ${proposal}`),
            launcherPath: LAUNCHER,
            stalePids: new Set(["101"]),
            records: new Map([[101, ["--review", "--proposal", proposal]]]),
            windows: new Map([
                [
                    101,
                    [
                        ["--review", "--proposal", proposal],
                        ["--review", "--repo", "/work/shop"],
                    ],
                ],
            ]),
            fronts: new Map([[101, 0]]),
        });

        expect(relaunchPlan(reviews, 101)).toEqual([
            { pid: 101, kind: "review", argv: ["--review", "--repo", "/work/shop", "--no-activate"], activate: false },
            { pid: 101, kind: "review", argv: ["--review", "--proposal", proposal], activate: true },
        ]);
    });

    it("never runs a hub's one-shot action again", () => {
        const argv = [
            "--hub",
            "--timeline-open",
            "t1",
            "--timeline-action",
            "a",
            "--palette",
            "--find",
            "x",
            "--digest",
            "--width",
            "900",
        ];

        expect(withoutHubActions(argv)).toEqual(["--hub", "--width", "900"]);
        expect(relaunchPlan([{ pid: 4, kind: "hub", argv, lossless: true }], 4)[0].argv).toEqual([
            "--hub",
            "--width",
            "900",
            "--resume",
        ]);
    });

    it("reopens copies of one window once, the frontmost copy when it is among them", () => {
        const settings = (pid: number): WindowFace => ({ pid, kind: "settings", argv: ["--window"], lossless: true });
        const plan = relaunchPlan([settings(5), settings(6), settings(7), ...faces], 6);

        expect(plan.filter((step) => step.kind === "settings")).toEqual([
            { pid: 6, kind: "settings", argv: ["--window"], activate: true },
        ]);
        expect(plan.map((step) => step.kind)).toEqual(["review", "hub", "settings"]);
    });

    it("opens everything behind when no face was in front", () => {
        const plan = relaunchPlan(faces, 999);
        expect(plan.every((step) => !step.activate && step.argv.at(-1) === "--no-activate")).toBe(true);
    });
});

describe("parseFrontmostPid", () => {
    it("reads lsappinfo's pid line", () => {
        expect(parseFrontmostPid('"pid"=55670\n')).toBe(55670);
        expect(parseFrontmostPid("")).toBeNull();
    });
});

describe("readFaceRecords", () => {
    it("reads valid records and skips broken ones", () => {
        const dir = mkdtempSync(join(tmpdir(), "faces-"));
        writeFileSync(join(dir, "11.json"), '{"pid":11,"argv":["--hub","--session","a b"]}');
        writeFileSync(join(dir, "12.json"), "{not json");
        writeFileSync(join(dir, "13.json"), '{"pid":13,"argv":[1]}');
        expect([...readFaceRecords(dir)]).toEqual([[11, ["--hub", "--session", "a b"]]]);
    });

    it("reads a review process's open windows", () => {
        const dir = mkdtempSync(join(tmpdir(), "faces-"));
        writeFileSync(
            join(dir, "21.json"),
            '{"pid":21,"argv":["--review","--repo","/a"],"windows":[["--review","--repo","/a"],["--review","--repo","/b"],[2]]}'
        );
        writeFileSync(join(dir, "22.json"), '{"pid":22,"argv":["--hub"]}');
        expect([...readFaceWindows(dir)]).toEqual([
            [
                21,
                [
                    ["--review", "--repo", "/a"],
                    ["--review", "--repo", "/b"],
                ],
            ],
        ]);
    });

    it("reads which review window was in front, counted among the readable windows", () => {
        const dir = mkdtempSync(join(tmpdir(), "faces-"));
        writeFileSync(
            join(dir, "21.json"),
            '{"pid":21,"argv":["--review"],"windows":[[2],["--review","--repo","/a"],["--review","--repo","/b"]],"front":2}'
        );
        writeFileSync(join(dir, "22.json"), '{"pid":22,"argv":["--review"],"windows":[["--review"]],"front":5}');
        writeFileSync(join(dir, "23.json"), '{"pid":23,"argv":["--review"],"windows":[["--review"]]}');
        expect([...readFaceFrontWindows(dir)]).toEqual([[21, 1]]);
    });

    it("answers no records, never an error, when the folder cannot be listed", () => {
        const notAFolder = join(mkdtempSync(join(tmpdir(), "faces-")), "faces");
        writeFileSync(notAFolder, "a file where the folder should be");
        expect(readFaceRecords(notAFolder).size).toBe(0);
    });
});

describe("the link relay", () => {
    it("starts in the background with its own flag, and is never reopened as a window", () => {
        expect(linkRelayOpenArgs("/Apps/Example.app")).toEqual([
            "open",
            "-n",
            "-g",
            "/Apps/Example.app",
            "--args",
            "--link-relay",
        ]);
        expect(windowFaceKind(["--link-relay"])).toBeNull();
    });
});

describe("a rebuild reopens exactly the faces it stopped", () => {
    const BUNDLE = "/Users/alice/Applications/GenesisTools.app";
    const ps = (...lines: string[]) => lines.join("\n");
    const plan = (options: { psStdout: string; stalePids: string[]; frontPid?: number }) =>
        relaunchCommands(
            planRelaunch({
                processes: processRows(options.psStdout),
                launcherPath: LAUNCHER,
                stalePids: new Set(options.stalePids),
                records: new Map(),
                frontPid: () => options.frontPid ?? null,
                environment: () => ({ HOME: "/Users/alice" }),
            }),
            BUNDLE
        ).map((command) => command.args);

    it("starts the widget it stopped again, behind the front app, without its one-shot settings or session", () => {
        const listing = ps(
            `  301 ${LAUNCHER} --link-relay`,
            `  302 ${LAUNCHER} --widget --session-key local:codex:abc --settings`,
            `  303 ${LAUNCHER} --hub --mode sessions --resume --no-activate`
        );

        expect(plan({ psStdout: listing, stalePids: ["301", "302", "303"], frontPid: 999 })).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
            [
                "open",
                "-n",
                "-g",
                "--env",
                "HOME=/Users/alice",
                BUNDLE,
                "--args",
                "--widget",
                "--ensure-running",
                "--no-activate",
            ],
            [
                "open",
                "-n",
                "-g",
                "--env",
                "HOME=/Users/alice",
                BUNDLE,
                "--args",
                "--hub",
                "--mode",
                "sessions",
                "--resume",
                "--no-activate",
            ],
        ]);
    });

    it("starts the feature settings face again without its page, under its new name", () => {
        const listing = ps(`  311 ${LAUNCHER} --clicky --page widgets.general`);

        expect(plan({ psStdout: listing, stalePids: ["311"] })).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
            ["open", "-n", "-g", "--env", "HOME=/Users/alice", BUNDLE, "--args", "--features", "--no-activate"],
        ]);
    });

    it("reopens a Meetings window on its meeting without playing the Moment it was started with again", () => {
        const listing = ps(
            `  341 ${LAUNCHER} --meetings --meeting m1 --play-request {"meeting":"m1","target":{"kind":"time","atSec":12}}`
        );

        expect(plan({ psStdout: listing, stalePids: ["341"] })).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
            [
                "open",
                "-n",
                "-g",
                "--env",
                "HOME=/Users/alice",
                BUNDLE,
                "--args",
                "--meetings",
                "--meeting",
                "m1",
                "--no-activate",
            ],
        ]);
    });

    it("drops the page and its context in the one-argument form the app writes", () => {
        const listing = ps(`  312 ${LAUNCHER} --features --page=meetings.window --page-context=--draft`);

        expect(plan({ psStdout: listing, stalePids: ["312"] })).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
            ["open", "-n", "-g", "--env", "HOME=/Users/alice", BUNDLE, "--args", "--features", "--no-activate"],
        ]);
    });

    it("never starts a face that was not running, nor a relay for short-lived faces alone", () => {
        const hubOnly = ps(`  321 ${LAUNCHER} --hub --mode sessions`);
        const commands = plan({ psStdout: hubOnly, stalePids: ["321"] });

        expect(commands.some((args) => args.includes("--widget"))).toBe(false);
        expect(commands.some((args) => args.includes("--features"))).toBe(false);
        expect(commands).toHaveLength(2);

        const shortLived = ps(`  331 ${LAUNCHER} --rpc {}`, `  332 ${LAUNCHER} --notify`, `  333 ${LAUNCHER} --widget`);
        expect(plan({ psStdout: shortLived, stalePids: ["331", "332"] })).toEqual([]);
    });

    it("starts a stopped relay again even when no window face comes back", () => {
        const listing = ps(`  341 ${LAUNCHER} --link-relay`, `  342 ${LAUNCHER} --rpc {}`);

        expect(plan({ psStdout: listing, stalePids: ["341", "342"] })).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
        ]);
    });

    it("lets the widget take focus only when it was the front face", () => {
        const listing = ps(`  351 ${LAUNCHER} --widget`);

        expect(plan({ psStdout: listing, stalePids: ["351"], frontPid: 351 }).at(-1)).toEqual([
            "open",
            "-n",
            "--env",
            "HOME=/Users/alice",
            BUNDLE,
            "--args",
            "--widget",
            "--ensure-running",
        ]);
    });
});

describe("a rebuild reopens each face on the environment it started with", () => {
    const BUNDLE = "/Users/alice/Applications/GenesisTools.app";
    const SANDBOX = "/tmp/meetings-sandbox";
    const listing = processRows(
        [`  401 ${LAUNCHER} --meetings --meeting m1`, `  402 ${LAUNCHER} --hub --mode sessions`].join("\n")
    );
    const capture = (environment: (pid: number) => Record<string, string> | null) =>
        planRelaunch({
            processes: listing,
            launcherPath: LAUNCHER,
            stalePids: new Set(["401", "402"]),
            records: new Map([[401, ["--meetings", "--meeting", "m1"]]]),
            frontPid: () => null,
            environment,
        });
    const environments: Record<number, Record<string, string>> = {
        401: { HOME: "/Users/alice", GENESIS_TOOLS_HOME: SANDBOX, PATH: "/usr/bin", GENESIS_TOOLS_BIN: "" },
        402: { HOME: "/Users/alice", PATH: "/usr/bin" },
    };

    it("gives a sandbox face its GENESIS_TOOLS_HOME back, and a face without one none", () => {
        const commands = relaunchCommands(
            capture((pid) => environments[pid] ?? null),
            BUNDLE
        ).map((command) => command.args);

        expect(commands).toEqual([
            ["open", "-n", "-g", BUNDLE, "--args", "--link-relay"],
            [
                "open",
                "-n",
                "-g",
                "--env",
                `GENESIS_TOOLS_HOME=${SANDBOX}`,
                "--env",
                "HOME=/Users/alice",
                BUNDLE,
                "--args",
                "--meetings",
                "--meeting",
                "m1",
                "--no-activate",
            ],
            [
                "open",
                "-n",
                "-g",
                "--env",
                "HOME=/Users/alice",
                BUNDLE,
                "--args",
                "--hub",
                "--mode",
                "sessions",
                "--resume",
                "--no-activate",
            ],
        ]);
    });

    it("leaves a face closed and names it when its environment cannot be read", () => {
        const result = capture((pid) => (pid === 401 ? null : (environments[pid] ?? null)));

        expect(result.steps.map((step) => step.kind)).toEqual(["hub"]);
        expect(result.unrestorable).toEqual([
            { pid: 401, kind: "meetings", argv: ["--meetings", "--meeting", "m1"], lossless: true },
        ]);
        expect(unrestorableMessage(result.unrestorable[0])).toBe(
            "did not reopen the meetings face (was pid 401): its environment could not be read, so it could come back " +
                "on another GENESIS_TOOLS_HOME; start it again yourself: --meetings --meeting m1"
        );
    });

    it("reopens one window per environment: the same settings window on two homes is two windows", () => {
        const settings = (pid: number, environment?: Record<string, string>): WindowFace => ({
            pid,
            kind: "settings",
            argv: [],
            lossless: false,
            ...(environment ? { environment } : {}),
        });
        const plan = relaunchPlan([settings(1), settings(2, { GENESIS_TOOLS_HOME: SANDBOX }), settings(3)], null);

        expect(plan.map((step) => step.pid)).toEqual([1, 2]);
        expect(plan[1].environment).toEqual({ GENESIS_TOOLS_HOME: SANDBOX });
    });

    it("keeps only the restored variables that are set", () => {
        expect(restoredEnvironment(environments[401])).toEqual({ GENESIS_TOOLS_HOME: SANDBOX, HOME: "/Users/alice" });
        expect(restoredEnvironment({ HOME: "/Users/alice", PATH: "/usr/bin" })).toEqual({ HOME: "/Users/alice" });
        expect(restoredEnvironment(environments[402])).toEqual({ HOME: "/Users/alice" });
        expect(faceHome(environments[401])).toBe(SANDBOX);
        expect(faceHome(environments[402])).toBe("/Users/alice");
    });

    it("never hands the build's own sandbox to a face through open", () => {
        const build = {
            PATH: "/usr/bin",
            HOME: "/tmp/build-home",
            GENESIS_TOOLS_HOME: "/tmp/build-sandbox",
            GENESIS_HUB_SERVER: "0",
        };
        expect(openEnvironment(build)).toEqual({ PATH: "/usr/bin" });
    });

    it("reads each stopped face's record from its own home, never a reused pid's record in another folder", () => {
        const root = mkdtempSync(join(tmpdir(), "faces-homes-"));
        const sandbox = join(root, "sandbox");
        const home = join(root, "home");
        const build = join(root, "build", ".genesis-tools", "app", "faces");
        const write = (dir: string, pid: number, argv: string[]) => {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${pid}.json`), SafeJSON.stringify({ pid, argv }));
        };
        const sandboxFaces = join(sandbox, ".genesis-tools", "app", "faces");
        const homeFaces = join(home, ".genesis-tools", "app", "faces");
        write(sandboxFaces, 11, ["--meetings", "--meeting", "a b"]);
        write(sandboxFaces, 12, ["--hub", "--session", "decoy"]);
        write(homeFaces, 12, ["--hub", "--session", "s1"]);
        write(build, 13, ["--widget"]);

        const read = readStoppedFaceRecords(
            new Map<number, Record<string, string> | null>([
                [11, { GENESIS_TOOLS_HOME: sandbox, HOME: home }],
                [12, { HOME: home }],
                [13, null],
            ]),
            build
        );

        expect([...read.records]).toEqual([
            [11, ["--meetings", "--meeting", "a b"]],
            [12, ["--hub", "--session", "s1"]],
            [13, ["--widget"]],
        ]);
        expect(read.recordDirs).toEqual([sandboxFaces, homeFaces, build]);
    });
});

describe("link route", () => {
    const APP = "/Users/example/Applications/GenesisTools.app/Contents/MacOS/GenesisTools";
    const listing = [
        ' 1) "loginwindow" ASN:0x0-0x1001: ',
        '    bundleID="com.apple.loginwindow"',
        '    pid = 618 token=[sess=1 pid=618] type="UIElement" flavor=3',
        '239) "GenesisTools" ASN:0x0-0x1c34a32e: (in front) ',
        '    bundleID="com.genesiscz.genesistools"',
        '    pid = 4101  !signalled type="UIElement" flavor=2 Version="1"',
        '240) "GenesisTools" ASN:0x0-0x1c373357: ',
        '    bundleID="com.genesiscz.genesistools"',
        '    pid = 4102  !signalled type="BackgroundOnly" flavor=2 Version="1"',
        '266) "GenesisTools" ASN:0x0-0x22062040: ',
        '    bundleID="com.genesiscz.genesistools"',
        '    pid = 4103  type="UIElement" flavor=2 Version="2"',
        '267) "GenesisTools" ASN:0x0-0x22063041: ',
        '    bundleID="com.genesiscz.genesistools"',
        '    pid = 4104  type="Foreground" flavor=2 Version="2"',
    ].join("\n");
    const commands = new Map([
        [4101, { command: `${APP} /Users/example/.genesis-tools/bin/gt-cc --resume abc`, startMs: 1 }],
        [4102, { command: `${APP} /Users/example/.bun/bin/bun run daemon.ts`, startMs: 2 }],
        [4103, { command: `${APP} --link-relay`, startMs: 3 }],
        [4104, { command: `${APP} --hub --resume --no-activate`, startMs: 4 }],
    ]);

    it("reads every application of lsappinfo list with its check-in order", () => {
        const apps = parseRunningApplications(listing);
        expect(apps.map((app) => [app.pid, app.bundleId, app.type])).toEqual([
            [618, "com.apple.loginwindow", "UIElement"],
            [4101, "com.genesiscz.genesistools", "UIElement"],
            [4102, "com.genesiscz.genesistools", "BackgroundOnly"],
            [4103, "com.genesiscz.genesistools", "UIElement"],
            [4104, "com.genesiscz.genesistools", "Foreground"],
        ]);
        expect(apps[1].order).toBeLessThan(apps[3].order);
    });

    it("names the launchers older than the relay as the ones that drop links", () => {
        const apps = parseRunningApplications(listing).filter((app) => app.bundleId === "com.genesiscz.genesistools");
        const route = linkRoute(apps.reverse(), commands);
        expect(route.target?.pid).toBe(4101);
        expect(route.relay?.pid).toBe(4103);
        expect(route.olderThanRelay.map((holder) => [holder.pid, holder.kind])).toEqual([
            [4101, "launcher"],
            [4102, "launcher"],
        ]);
        const problem = linkRouteProblem(route) ?? "";
        expect(problem).toContain("pid 4101");
        expect(problem).toContain("these 2 launcher(s)");
    });

    it("has no problem when the relay is the oldest instance", () => {
        const route = linkRoute(
            [
                { pid: 4103, order: 1 },
                { pid: 4104, order: 2 },
            ],
            commands
        );
        expect(route.target?.kind).toBe("relay");
        expect(linkRouteProblem(route)).toBeNull();
        expect(describeLinkRoute(route)).toBe("the link relay takes them (pid 4103)");
    });

    it("names a router as stuck only once it outlived a minute", () => {
        const startMs = Date.UTC(2026, 10, 20, 8, 0, 0);
        const route = linkRoute(
            [{ pid: 4200, order: 1 }],
            new Map([[4200, { command: `${APP} https://example.test/a`, startMs }]])
        );
        expect(route.target?.kind).toBe("router");
        expect(linkRouteProblem(route, startMs + 5_000)).toBeNull();
        const problem = linkRouteProblem(route, startMs + 120_000) ?? "";
        expect(problem).toContain("STUCK LINK ROUTER");
        expect(problem).toContain("kill 4200");
    });

    it("names a run by the word that names its holder only, without Bun's preloads, its script, any flag or any value", () => {
        expect(
            holderArgs(
                `${APP} /Users/example/.genesis-tools/bin/gt-cc --preload /repo/a.ts --preload /repo/b.ts /repo/src/cc/index.ts run work --resume abc`
            )
        ).toBe("gt-cc …");
        expect(
            holderArgs(`${APP} /Users/example/.genesis-tools/bin/gt-cc --preload /repo/a.ts /repo/src/cc/index.ts`)
        ).toBe("gt-cc");
        expect(holderArgs(`${APP} --hub`)).toBe("--hub");
        expect(holderArgs(`${APP} --hub --resume`)).toBe("--hub …");
        expect(holderArgs(APP)).toBe("");
        // A value, a prompt or a credential never reaches the status line or the log.
        expect(holderArgs(`${APP} /usr/local/bin/gt-ask ask what is my fixture-secret --api-key=fixture-key`)).toBe(
            "gt-ask …"
        );
        expect(holderArgs(`${APP} /usr/local/bin/gt-ask ask fixture-secret`)).toBe("gt-ask …");
        expect(holderArgs(`${APP} /opt/bun run poll.ts --token fixture-secret`)).toBe("bun …");
        expect(holderArgs(`${APP} --rpc {"q":"fixture-secret"}`)).toBe("--rpc …");
        // A word spelled like a flag can be a flag's value or a word of a prompt, so no later flag is kept.
        expect(holderArgs(`${APP} /usr/local/bin/gt-ask --password --fixture-secret`)).toBe("gt-ask …");
        expect(holderArgs(`${APP} /usr/local/bin/gt-ask ask about --fixture-codename please`)).toBe("gt-ask …");
        expect(holderArgs(`${APP} /usr/local/bin/gt-ask -pfixture-secret -v`)).toBe("gt-ask …");
        // A first word that is neither a path, a link, a face flag nor a bare program shows as the mark alone.
        expect(holderArgs(`${APP} -pfixture-secret`)).toBe("…");
        expect(holderArgs(`${APP} --token=fixture-secret --hub`)).toBe("…");
        // A link keeps its scheme and host; user-info, path, query and fragment can each carry a token.
        expect(holderArgs(`${APP} https://example.test/reset?token=fixture-secret#x`)).toBe("https://example.test/…");
        expect(holderArgs(`${APP} https://user:fixture-secret@example.test`)).toBe("https://example.test/…");
        expect(holderArgs(`${APP} genesis-tools://hub/fixture-secret-token`)).toBe("genesis-tools://hub/…");
        expect(holderArgs(`${APP} genesis-tools://hub`)).toBe("genesis-tools://hub");
        expect(holderArgs(null)).toBeNull();
    });

    it("tells a launcher from a face, a router and the relay", () => {
        expect(linkHolderKind(`${APP} /bin/sleep 3`)).toBe("launcher");
        expect(linkHolderKind(`${APP} bun --version`)).toBe("launcher");
        expect(linkHolderKind(`${APP} --rpc {}`)).toBe("face");
        expect(linkHolderKind(APP)).toBe("face");
        expect(linkHolderKind(`${APP} https://example.test/a`)).toBe("router");
        expect(linkHolderKind(`${APP} genesis-tools://hub?session=abc`)).toBe("face");
        expect(linkHolderKind(`${APP} --link-relay`)).toBe("relay");
        expect(linkHolderKind(null)).toBe("unknown");
    });
});

describe("relayStartedSince", () => {
    // 2026-12-10 12:36:45Z as Swift's JSONEncoder writes it (seconds since 2001-01-01).
    const startedAt = 818_599_005;
    const startedMs = (startedAt + 978_307_200) * 1000;

    it("names the relay that started after the build opened it", () => {
        expect(
            relayStartedSince({ pid: 42, startedAt, heartbeatAt: startedAt, cleanExit: false }, startedMs - 500)
        ).toBe(42);
    });

    it("ignores the state the reaped relay left behind", () => {
        expect(relayStartedSince({ pid: 42, startedAt, cleanExit: true }, startedMs + 60_000)).toBeNull();
    });

    it("ignores a state file of another shape", () => {
        expect(relayStartedSince(null, 0)).toBeNull();
        expect(relayStartedSince({ pid: "42", startedAt }, 0)).toBeNull();
        expect(relayStartedSince({ startedAt }, 0)).toBeNull();
    });
});
