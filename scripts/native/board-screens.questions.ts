#!/usr/bin/env bun
/**
 * Draws the windows that ask whether a tool may use an AI account, with invented accounts, as `consentNotice` writes
 * them. The app has no flag for these windows, so its test `RequestPresentShots` draws them off screen.
 *
 *   bun scripts/native/board-screens.questions.ts <folder>
 *
 * The folder is the `--questions` of `board-screens.ts`.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { consentNotice } from "@genesiscz/utils/ai/consent/notice";
import type { ConsentAccount, ConsentRequest } from "@genesiscz/utils/ai/consent/types";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";

const MODELS = [
    { id: "sonnet", title: "Claude Sonnet, recommended" },
    { id: "haiku", title: "Claude Haiku" },
];
const TEXT =
    "You answer a question from these notes.\n\nNote 1: The garden is watered on Mondays.\nNote 2: Lunch moved to 12:30.\nQuestion: when is lunch?";

const account = (name: string, more: Partial<ConsentAccount> = {}): ConsentAccount => ({
    id: `acc_${name}`,
    name,
    provider: "anthropic-sub",
    costs: "plan",
    room: "5 h 34% used, week 61% used",
    stopped: null,
    usd: null,
    models: MODELS,
    ...more,
});

/** An agent asks: who it is, what the yes covers and what not, what is sent, and the text itself. */
function fromAgent(): ConsentRequest {
    return {
        id: "ai-use:brain:answer:agent",
        use: {
            tool: "brain",
            toolTitle: "Brain",
            use: "answer",
            title: "Answer your questions",
            covers: "answers to your questions",
            notCovered: ["reading mail", "reminders"],
        },
        purpose: "It answers your question about the plans for the week.",
        startedBy: {
            kind: "agent",
            harness: "claude",
            session: null,
            title: "Garden plan",
            command: "tools brain ask",
        },
        sends: {
            sources: [
                { count: 3, one: "note", many: "notes" },
                { count: 2, one: "mail", many: "mails" },
                { count: 1, one: "meeting", many: "meetings" },
            ],
            // The test puts its own file here.
            text: { file: "/replaced", bytes: Buffer.byteLength(TEXT), words: TEXT.split(/\s+/).length },
        },
        guess: { tokens: 960, from: "counted" },
        why: { kind: "first" },
        accounts: [
            account("work"),
            account("personal"),
            account("team", {
                stopped: { id: "acc_team", why: "limit", until: new Date(2027, 0, 15, 9, 0).toISOString() },
            }),
        ],
        ticked: ["acc_work"],
    };
}

const folder = process.argv[2];

if (!folder) {
    out.printlnErr("usage: bun scripts/native/board-screens.questions.ts <folder>");
    process.exitCode = 2;
} else {
    const target = resolve(folder);
    mkdirSync(target, { recursive: true });
    const notices = join(target, "notices.json");
    const agent = { notice: consentNotice(fromAgent(), new Date(2027, 0, 15, 8, 0)), text: TEXT };
    await Bun.write(notices, SafeJSON.stringify({ agent }, null, 2));

    const test = Bun.spawn(["bun", "run", "app:test", "--", "--filter", "RequestPresentShots"], {
        cwd: resolve(import.meta.dir, "..", ".."),
        env: { ...env.getProcessEnv(), REQUEST_PRESENT_SHOTS: join(target, "ask"), REQUEST_PRESENT_NOTICES: notices },
        stdout: "inherit",
        stderr: "inherit",
    });
    process.exitCode = await test.exited;
}
