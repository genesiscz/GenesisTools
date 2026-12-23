import assert from "node:assert/strict";
import { Executor } from "@genesiscz/utils/cli";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { z } from "zod";
import { withFixture, withScratch } from "../lib/bench/fixture";
import { scriptedPlanner } from "../lib/bench/scripted-planner";
import { ComputerUse } from "../lib/computer-use/session";
import { setCursorFeedbackEnabled } from "../lib/runner";

/**
 * Two clients, each a process of its own, fill two windows at the same time. The windows lie on top of each other
 * behind the app of the user, and that app keeps the keyboard. Uses no model and no account.
 */
const help = `Usage: bun src/control/scripts/two-clients-smoke.ts [--runs <n>] [--picture <always|never>]
Prints one JSON line for each run. Leave the Mac alone while it runs: an app that you bring to the front fails a run.`;
const clientResult = z.object({
    ok: z.boolean(),
    error: z.string().optional(),
    startedAt: z.number(),
    endedAt: z.number(),
});

function option(name: string) {
    const at = Bun.argv.indexOf(name);
    return at < 0 ? undefined : Bun.argv[at + 1];
}

function mail(name: string) {
    return { to: `${name}@example.com`, subject: `Lunch with ${name}`, body: `Is 12:30 fine, ${name}?` };
}

async function client(pid: string, name: string, picture: "always" | "never") {
    const { to, subject, body } = mail(name);
    const lines = [
        `type ${SafeJSON.stringify(to)} in "To"`,
        `type ${SafeJSON.stringify(subject)} in "Subject"`,
        `type ${SafeJSON.stringify(body)} in "Message"`,
        'click "Save draft"',
        'expect "Draft saved"',
        "done",
    ];
    const computer = new ComputerUse({ livePlanner: async () => scriptedPlanner([lines]) });
    try {
        const startedAt = Date.now();
        const result = await computer.live({ app: pid, timeout_ms: 20_000 }).drive({
            goal: `Write to ${to} with the subject ${subject} and the message ${body}. Save it as a draft.`,
            model: { kind: "session", model: "script", share_window: true },
            picture,
            confirm: "refuse",
        });
        out.result({ ok: result.ok, error: result.ok ? undefined : result.error, startedAt, endedAt: Date.now() });
    } finally {
        computer.close_session();
    }
}

/** The app that has the keyboard, by its serial number. Asks the window server and needs no grant. */
async function frontApp() {
    const { stdout } = await new Executor({ prefix: "lsappinfo" }).exec(["front"], { timeout: 5000 });
    return stdout.trim();
}

async function play(picture: "always" | "never", run: number) {
    return withScratch("first", (one) =>
        withScratch("second", (two) =>
            withFixture({ scene: "draft", seed: run, folder: one }, (first) =>
                withFixture({ scene: "draft", seed: run + 100, folder: two }, async (second) => {
                    const fronts = new Set([await frontApp()]);
                    let done = false;
                    const watch = (async () => {
                        while (!done) {
                            fronts.add(await frontApp());
                            await Bun.sleep(50);
                        }
                    })();
                    const parts = [
                        { fixture: first, name: "anna" },
                        { fixture: second, name: "boris" },
                    ];
                    const bun = new Executor({ prefix: process.execPath });
                    let replies: Awaited<ReturnType<typeof bun.exec>>[];
                    try {
                        replies = await Promise.all(
                            parts.map(({ fixture, name }) =>
                                bun.exec([import.meta.path, "--client", String(fixture.pid), name, picture], {
                                    timeout: 40_000,
                                })
                            )
                        );
                    } finally {
                        done = true;
                        await watch;
                    }
                    // The fixture writes its state ten times a second.
                    await Bun.sleep(400);
                    const [a, b] = replies.map(({ stdout, stderr }) => {
                        const line = stdout.trim().split("\n").at(-1) ?? "";
                        assert.ok(line.startsWith("{"), `a client said nothing: ${stderr.slice(-400)}`);
                        return clientResult.parse(SafeJSON.parse(line, { strict: true }));
                    });
                    const together = Math.min(a.endedAt, b.endedAt) - Math.max(a.startedAt, b.startedAt);
                    const problems = [a, b].flatMap(({ error }) => error ?? []);
                    for (const { fixture, name } of parts) {
                        const state = fixture.rows().findLast((row) => row.kind === "state");
                        try {
                            assert.partialDeepStrictEqual(state, { state: { ...mail(name), saved: 1, sent: 0 } });
                        } catch {
                            problems.push(`the window of ${name} has ${SafeJSON.stringify(state)}`);
                        }
                    }
                    if (together <= 0) {
                        problems.push("the clients did not work at the same time");
                    }
                    if (fronts.size > 1) {
                        problems.push(`the app in front changed: ${[...fronts].join(", ")}`);
                    }
                    return {
                        run,
                        pass: problems.length === 0,
                        problems,
                        togetherMs: together,
                        clientMs: [a, b].map(({ startedAt, endedAt }) => endedAt - startedAt),
                    };
                })
            )
        )
    );
}

if (Bun.argv.includes("--help")) {
    out.print(help);
    process.exit(0);
}

setCursorFeedbackEnabled(false);
const at = Bun.argv.indexOf("--client");
if (at > 0) {
    await client(Bun.argv[at + 1], Bun.argv[at + 2], z.enum(["always", "never"]).parse(Bun.argv[at + 3]));
} else {
    const picture = z.enum(["always", "never"]).parse(option("--picture") ?? "never");
    let failed = 0;
    for (let run = 1; run <= Number(option("--runs") ?? 1); run++) {
        const row = await play(picture, run);
        failed += row.pass ? 0 : 1;
        out.result(row);
    }
    process.exitCode = failed ? 1 : 0;
}
