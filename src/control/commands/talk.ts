import { isInteractive } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { ui } from "@genesiscz/utils/cli/ui";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { openVoiceCapsule, type VoiceCapsuleHandle } from "@genesiscz/utils/macos/voice-capsule";
import type { Command } from "commander";
import type { TalkResult, TalkStatus } from "../lib/computer-use/live-talk";
import { CONFIRMS, modelFor, wholeNumber } from "./drive";

interface TalkFlags {
    app?: string;
    language: string;
    input: string;
    model: string;
    warm: boolean;
    shareWindow?: boolean;
    apps?: string[];
    confirm: "ask" | "refuse";
    compose?: boolean;
    capsule?: "on" | "off";
    timeout: number;
    json?: boolean;
}

function outcome({ ok, answer, error, needs }: TalkResult): string {
    return ok ? (answer ?? "done") : needs ? `waits for a yes: ${needs}` : (error ?? "not done");
}

/** One line for each status, and nothing for the plan of a sentence that is not over. */
function tell(status: TalkStatus) {
    switch (status.kind) {
        case "draft":
            return;
        case "start":
            return ui.info(`heard: ${status.goal}`);
        case "step":
            return ui.dim(`  ${status.step}`);
        case "steer":
            return ui.info(`changes the plan: ${status.words}`);
        case "next":
            return ui.info(`next: ${status.goal}`);
        case "stop":
            return ui.warn(`stopped: ${status.goal}`);
        case "end":
            return status.result.ok ? ui.ok(outcome(status.result)) : ui.err(outcome(status.result));
    }
}

/** The capsule shows the words and the state. The steps are in the status window of the run. */
function show(status: TalkStatus, capsule: VoiceCapsuleHandle | null) {
    if (status.kind === "draft") {
        capsule?.send({ kind: "state", state: "thinking" });
    } else if (status.kind === "start" || status.kind === "steer") {
        capsule?.send({ kind: "state", state: "acting" });
    } else if (status.kind === "end") {
        const { ok, answer, needs } = status.result;
        if (ok && answer) {
            capsule?.send({ kind: "final", text: answer });
        }
        capsule?.send(
            ok
                ? { kind: "state", state: "idle" }
                : { kind: "decision", status: "hold", label: needs ?? outcome(status.result) }
        );
    }
}

async function talk(flags: TalkFlags) {
    const [
        { ComputerUse },
        { PlannerKeeper },
        { nativeStatus },
        { filePlanMemory },
        { LiveTalkHost },
        { Talk },
        { ensureBinaryAsync, axCommandLine },
        { openAppleStt },
        feed,
    ] = await Promise.all([
        import("../lib/computer-use/session"),
        import("../lib/computer-use/live-planner-kept"),
        import("../lib/computer-use/live-status"),
        import("../lib/computer-use/live-memory"),
        import("../lib/talk-host"),
        import("../lib/computer-use/live-talk"),
        import("../lib/runner"),
        import("@genesiscz/utils/ai/stt/providers/apple"),
        import("@genesiscz/utils/macos/voice-capsule-feed"),
    ]);
    const model = modelFor({ ...flags, warm: flags.warm && flags.model.startsWith("openai-sub/") });
    const planners = new PlannerKeeper();
    const computer = new ComputerUse({
        livePlanner: planners.lease,
        liveStatus: nativeStatus,
        liveMemory: filePlanMemory(),
    });
    if (model.kind !== "apple") {
        planners.warm(model);
    }
    const isMic = flags.input === "mic";
    await withInterrupt(
        async (signal) => {
            let capsule: VoiceCapsuleHandle | null = null;
            let host: InstanceType<typeof LiveTalkHost> | undefined;
            let conversation: InstanceType<typeof Talk> | undefined;
            let speech: ReturnType<typeof openAppleStt> | undefined;
            // The microphone stops when the recognizer does, not only when the user interrupts.
            const capture = new AbortController();
            try {
                const wantsCapsule = flags.capsule ? flags.capsule === "on" : isMic && isInteractive();
                capsule = wantsCapsule ? openVoiceCapsule({ signal }) : null;
                host = new LiveTalkHost(computer, {
                    app: flags.app,
                    model,
                    confirm: flags.confirm,
                    compose: flags.compose,
                    apps: flags.apps,
                    timeoutMs: flags.timeout * 1000,
                    onStatus: (status) => {
                        if (flags.json) {
                            out.print(`${SafeJSON.stringify({ ms: Math.round(performance.now()), ...status })}\n`);
                        } else {
                            tell(status);
                        }
                        show(status, capsule);
                    },
                });
                conversation = new Talk(host);
                const binary = await ensureBinaryAsync({ signal, trigger: "live-speech" });
                speech = openAppleStt({
                    command: axCommandLine(binary, ["live-speech", "--languages", flags.language, "--rate", "16000"]),
                    signal,
                });
                const recognizer = speech;
                await recognizer.ready;
                const sound = feed.pumpAudio(
                    recognizer,
                    flags.input,
                    AbortSignal.any([signal, capture.signal]),
                    capsule
                );
                void sound.catch(() => recognizer.close());
                for await (const event of recognizer.events()) {
                    feed.showOnCapsule(capsule, event);
                    if (event.kind === "speech_start") {
                        conversation.begin();
                    } else if (event.kind === "partial") {
                        conversation.partial(event.text);
                    } else if (event.kind === "speech_end") {
                        conversation.pause(event.text, event.others);
                    } else if (event.kind === "final") {
                        conversation.final(event.text, event.others);
                    } else if (event.kind === "error") {
                        throw new Error(event.error);
                    }
                }
                capture.abort();
                await sound;
                await conversation.idle();
            } finally {
                capture.abort();
                await conversation?.close();
                await speech?.close();
                await capsule?.close();
                host?.close();
                computer.close_session();
                planners.close();
            }
        },
        { handleTermination: true }
    );
}

export function registerTalkCommand(program: Command): void {
    program
        .command("talk")
        .description(
            "Speak to the app in front of you, or name another one (open Brave, show me the tabs in Brave). Your words become text on this Mac. A plain command (scroll down, next tab, click Save, in English or Czech) runs without a model, a longer one runs like `drive`, and new words correct a run under way. Say stop to end it."
        )
        .option("--app <name>", "work only in this app (default: the one in front when you begin to speak)")
        .option("--language <codes>", "what you speak, one to three", "en-US,cs-CZ")
        .option("--input <source>", "mic, - for sound on stdin, or a file (16-bit mono, 16 kHz)", "mic")
        .option("--model <id>", "apple (on this Mac), or provider/model, such as openai-sub/gpt-6-luna", "apple")
        .option(
            "--share-window",
            "allow a model outside this Mac to read the window you speak to, and the apps you name"
        )
        .option(
            "--no-warm",
            "start a new conversation with the model for each plan (ChatGPT subscriptions keep one open)"
        )
        .option("--apps <names>", "other apps every run may go to, also when you do not name them", (value) =>
            value
                .split(",")
                .map((app) => app.trim())
                .filter(Boolean)
        )
        .option("--confirm [how]", "before a step whose label reads as risky: ask or refuse (default: ask)")
        .option("--compose", "allow typed text that you did not say")
        .option("--capsule [when]", "the small voice window: on or off (default: on with a microphone)")
        .option("--timeout <seconds>", "end one command after this time", wholeNumber, 60)
        .option("--json", "print each status as one JSON line")
        .action(async (flags: TalkFlags) => {
            const command = { tool: "tools control", subcommand: ["talk"] };
            const confirm = await pickEnumFlag({
                ...command,
                flag: "--confirm",
                given: flags.confirm,
                values: CONFIRMS,
                fallback: "ask",
            });
            if (confirm === null) {
                return;
            }

            const capsule = await pickEnumFlag({
                ...command,
                flag: "--capsule",
                given: flags.capsule,
                values: ["on", "off"] as const,
            });
            if (capsule === null) {
                return;
            }

            await talk({ ...flags, confirm, capsule });
        });
}
