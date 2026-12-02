import { describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { env } from "@genesiscz/utils/env";
import { resetTmuxBinCache } from "@genesiscz/utils/tmux/bin";
import { listTmuxSessionActivePanes } from "@genesiscz/utils/tmux/sessions";
import {
    createSocketHealer,
    defaultTmuxSocketPath,
    type SocketHealDeps,
    type TmuxServerProcess,
} from "@genesiscz/utils/tmux/socket-heal";

const UID = 501;

function fixture(input: {
    probes: Array<"reachable" | "absent" | "unknown">;
    servers?: TmuxServerProcess[];
    tmpdir?: string;
}) {
    const signals: number[] = [];
    const folders: string[] = [];
    const answers = [...input.probes];
    let clock = 0;
    const deps: SocketHealDeps = {
        probe: async () => answers.shift() ?? "absent",
        servers: () => input.servers ?? [],
        isDefaultServerCommand: (command) => !/ -[LS] /.test(command),
        tmpdir: input.tmpdir,
        uid: UID,
        signal: (pid) => {
            signals.push(pid);
        },
        ensureSocketDir: (dir) => {
            folders.push(dir);
        },
        now: () => clock,
        sleep: async (ms) => {
            clock += ms;
        },
    };

    return { deps, signals, folders, advance: (ms: number) => (clock += ms) };
}

const dashboardServer: TmuxServerProcess = {
    pid: 13453,
    command: "tmux new-session -d -s dd-0d1bda63",
    tmpdir: undefined,
};

describe("tmux socket heal", () => {
    test("a server that answers is left alone", async () => {
        const { deps, signals } = fixture({ probes: ["reachable"], servers: [dashboardServer] });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "reachable" });
        expect(signals).toEqual([]);
    });

    test("an answer that is not an absent server is not a reason to signal", async () => {
        const { deps, signals } = fixture({ probes: ["unknown"], servers: [dashboardServer] });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "unknown" });
        expect(signals).toEqual([]);
    });

    test("no tmux server at all means the absence is real", async () => {
        const { deps, signals } = fixture({ probes: ["absent"] });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "no-server" });
        expect(signals).toEqual([]);
    });

    test("a live default server whose socket is gone gets SIGUSR1 and its socket folder checked", async () => {
        const { deps, signals, folders } = fixture({
            probes: ["absent", "absent", "reachable"],
            servers: [dashboardServer],
        });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "restored", pid: 13453 });
        expect(signals).toEqual([13453]);
        expect(folders).toEqual([dirname(defaultTmuxSocketPath({ tmpdir: undefined, uid: UID }))]);
    });

    test("servers of other sockets and other temp folders are never signalled", async () => {
        const { deps, signals } = fixture({
            probes: ["absent"],
            tmpdir: "/private/tmp/run-a",
            servers: [
                { pid: 41, command: "tmux -L work new-session -d", tmpdir: "/private/tmp/run-a" },
                { pid: 42, command: "tmux -S /tmp/other new-session -d", tmpdir: "/private/tmp/run-a" },
                { pid: 43, command: "tmux new-session -d -s probe", tmpdir: "/private/tmp/run-b" },
                { pid: 44, command: "tmux new-session -d -s probe", tmpdir: undefined },
            ],
        });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "no-server" });
        expect(signals).toEqual([]);
    });

    test("two servers that could own the socket are reported and none is signalled", async () => {
        const { deps, signals } = fixture({
            probes: ["absent"],
            servers: [dashboardServer, { ...dashboardServer, pid: 13999 }],
        });

        expect(await createSocketHealer(deps)()).toEqual({ kind: "ambiguous", pids: [13453, 13999] });
        expect(signals).toEqual([]);
    });

    test("a signal that did not help is not repeated until the gap has passed", async () => {
        const { deps, signals, advance } = fixture({ probes: [], servers: [dashboardServer] });
        const ensure = createSocketHealer(deps, { minSignalGapMs: 10_000, settleMs: 200 });

        expect(await ensure()).toEqual({ kind: "unrestored", pid: 13453 });
        expect(await ensure()).toEqual({ kind: "throttled", pid: 13453 });
        expect(signals).toEqual([13453]);

        advance(10_000);
        expect(await ensure()).toEqual({ kind: "unrestored", pid: 13453 });
        expect(signals).toEqual([13453, 13453]);
    });
});

describe("tmux socket heal on a real server", () => {
    const tmux = Bun.which("tmux");
    // Without the test preload's private TMUX_TMPDIR this would use the user's own default socket: never run it then.
    const privateSocketFolder = env.get("TMUX_TMPDIR");

    test.skipIf(!tmux || !privateSocketFolder)(
        "a live server whose socket was removed lists its sessions again",
        async () => {
            if (!tmux) {
                return;
            }

            resetTmuxBinCache();
            const uid = process.getuid?.() ?? -1;
            const tmpdir = env.get("TMUX_TMPDIR");
            // The test preload gives this run its own TMUX_TMPDIR, so this server and its socket are private to the run.
            expect(tmpdir).toBeTruthy();
            const socket = defaultTmuxSocketPath({ tmpdir: tmpdir || undefined, uid });
            // Bun 1.4 hands a child the environment this process started with, not what the preload wrote into
            // process.env, so the child must be given process.env or tmux uses the user's own default socket.
            const run = (args: string[]) =>
                Bun.spawnSync([tmux, ...args], { stdio: ["ignore", "pipe", "ignore"], env: process.env });
            const started = Bun.spawnSync(
                [tmux, "-f", "/dev/null", "new-session", "-d", "-s", "heal-probe", "sleep 300"],
                {
                    stdio: ["ignore", "ignore", "ignore"],
                    env: process.env,
                }
            );
            expect(started.exitCode).toBe(0);
            const pid = Number(new TextDecoder().decode(run(["display-message", "-p", "#{pid}"]).stdout).trim());

            try {
                expect(existsSync(socket)).toBe(true);
                unlinkSync(socket);
                expect(run(["list-sessions"]).exitCode).not.toBe(0);

                const panes = await listTmuxSessionActivePanes();

                expect([...panes.keys()]).toEqual(["heal-probe"]);
                expect(existsSync(socket)).toBe(true);
                expect(run(["list-sessions"]).exitCode).toBe(0);
            } finally {
                // The preload stops the server by its socket at exit. Only a run that lost the socket needs the pid.
                if (!existsSync(socket) && pid > 0) {
                    process.kill(pid, "SIGTERM");
                }
            }
        }
    );
});
