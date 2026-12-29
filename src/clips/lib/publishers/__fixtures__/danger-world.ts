import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { testChildEnv } from "@genesiscz/utils/test/child-env";
import { postDue } from "../hand-over";
import type { PostRecord } from "../post-record";
import { fakePosting, type SharedWorld, saveTestClip, type TestPosting, testHome } from "../test-posting";

/** A test home, the fake sites and what a second process needs to reach them. */
export interface DangerWorld {
    home: string;
    world: SharedWorld;
    posting: TestPosting;
    children: Array<ReturnType<typeof Bun.spawn>>;
    /** Moves the clock of every process, in milliseconds from now. */
    sleepUntil: (ms: number) => void;
    /** Starts a script of this folder as a process of its own. It answers when the process says "ready" or ends. */
    spawn: (script: "danger-service.ts" | "danger-sender.ts", args: string[]) => ReturnType<typeof Bun.spawn>;
    /** Starts the service as a process of its own. */
    startService: () => Promise<boolean>;
    /** The run of the next minute: the clock hands each due post to the service. */
    clock: () => Promise<PostRecord[]>;
    close: () => Promise<void>;
}

export function openWorld(): DangerWorld {
    const home = testHome();
    const before = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", home);
    const world: SharedWorld = {
        base: "",
        vaultFile: join(home, "vault.json"),
        clockFile: join(home, "clock"),
        offlineFile: join(home, "offline"),
    };
    const posting = fakePosting({}, world);
    world.base = posting.sites.address;
    saveTestClip(3 * 1024 * 1024);
    const children: DangerWorld["children"] = [];
    const dir = join(home, "svc");
    const spawn: DangerWorld["spawn"] = (script, args) => {
        const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, script), ...args], {
            stdout: "pipe",
            stderr: "inherit",
            env: testChildEnv({ DANGER_WORLD: SafeJSON.stringify(world) }),
        });
        children.push(child);
        return child;
    };
    const startService = async () => {
        const reader = (spawn("danger-service.ts", [dir]).stdout as ReadableStream<Uint8Array>).getReader();
        const { value } = await reader.read();
        return new TextDecoder().decode(value).startsWith("ready");
    };

    return {
        home,
        world,
        posting,
        children,
        sleepUntil: (ms) => writeFileSync(world.clockFile, String(ms)),
        spawn,
        startService,
        clock: () => postDue(posting.deps, { dir, start: startService }, new AbortController().signal),
        close: async () => {
            for (const child of children.splice(0)) {
                child.kill("SIGKILL");
                await child.exited;
            }

            await posting.sites.stop();
            env.testing.set("GENESIS_TOOLS_HOME", before);
            rmSync(home, { recursive: true, force: true });
        },
    };
}
