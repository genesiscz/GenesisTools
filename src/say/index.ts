#!/usr/bin/env bun

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { getModelsForTask } from "@genesiscz/utils/ai/ModelManager";
import { rememberVoice } from "@genesiscz/utils/ai/media/voice-prints";
import { getProvidersForTask } from "@genesiscz/utils/ai/providers";
import { ai } from "@genesiscz/utils/ai/tasks/facade";
import { type SpeakOptions, Synthesizer } from "@genesiscz/utils/ai/tasks/Synthesizer";
import { bookSpeech } from "@genesiscz/utils/ai/tasks/speech-booking";
import type { AIProviderType } from "@genesiscz/utils/ai/types.ts";
import { type RentedSpeech, rentedNotice, speakRented } from "@genesiscz/utils/ai/voices/rented";
import { changeSayProfile, type SayVoice, saySpeaker, sayVoiceOf } from "@genesiscz/utils/ai/voices/say-voice";
import { askToSend } from "@genesiscz/utils/ai/voices/send-ask";
import { copySend } from "@genesiscz/utils/ai/voices/sends";
import { typedVoiceProblem } from "@genesiscz/utils/ai/voices/typed-voice";
import { playBuffer } from "@genesiscz/utils/audio/playback";
import { launcherConfigArgs } from "@genesiscz/utils/bun/launcher-config";
import { runTool } from "@genesiscz/utils/cli";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli/executor";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseVariadic } from "@genesiscz/utils/cli/variadic";
import { env } from "@genesiscz/utils/env";
import { logger, out } from "@genesiscz/utils/logger";
import {
    DEFAULT_APP_NAME,
    isSettableField,
    LOCAL_PROVIDERS,
    PICKED_PROVIDERS,
    pickedProviders,
    type SayAppConfig,
    SayConfigManager,
    type SayProvider,
    SETTABLE_FIELDS,
    type SettableField,
} from "@genesiscz/utils/macos/SayConfigManager.ts";
import { normalizeVolume } from "@genesiscz/utils/macos/tts.ts";
import * as p from "@genesiscz/utils/prompts/p";
import { formatTable } from "@genesiscz/utils/table.ts";
import { Command } from "commander";
import pc from "picocolors";
import { accountSpeaker, typedOptions } from "./lib/account-speaker";
import { SayAudioCache } from "./lib/cache";
import { captureCallerContext } from "./lib/caller";
import { failedSayOutcome, newCallId, type SayCallRequest, tryRecordCall, withCallLog } from "./lib/calls";
import { registerCallLogCommands, showCallLogs, showCallStats } from "./lib/calls-view";
import { checkSayAccountCredential, checkSayCredential, findSayAccount, type SayAccount } from "./lib/credential";
import { speakWithProfile } from "./lib/speak";
import { getSayStorage } from "./lib/storage";
import { hasNothingToSay, registerSyntaxCommand, tellAboutCues } from "./lib/syntax";

interface SayOptions {
    volume?: number;
    voice?: string | true;
    rate?: number;
    wait?: boolean;
    app?: string;
    mute?: boolean;
    unmute?: boolean;
    provider?: SayProvider;
    account?: string;
    language?: string;
    format?: "mp3" | "wav";
    file?: string;
    output?: string;
    stream?: boolean;
    noStream?: boolean;
    model?: string;
    save?: boolean;
    unset?: string[];
    fallback?: boolean;
    logs?: boolean;
    stats?: boolean;
    wake?: boolean;
}

const program = new Command()
    .name("say")
    .description(
        "Text-to-speech with pluggable backends (macOS, xAI Grok, OpenAI, ElevenLabs, Zyphra). Supports per-app config profiles."
    )
    .argument(
        "[message...]",
        `Text to speak (omit to read --file or open the config TUI). It may hold cues for the voice, such as "[pause 0.5s]" or "[whisper]": ${toolCommand("say syntax")}`
    )
    .option("--volume <n>", "Volume (0.0-1.0 or 0-100%)", parseFloat)
    .option(
        "--voice [name]",
        "Voice id (provider-specific), or the name of a voice that you learned. Pass --voice with no value to list available voices."
    )
    .option(
        "--rate <n>",
        "Speed: 0..2 multiplier or 0..200%. 0=slowest, 1 (or 100)=default, 2 (or 200)=fastest. Provider speeds are matched to macOS native (~0.81×..1.86×) so the same --rate sounds identical on macOS and xAI.",
        parseFloat
    )
    .option(
        "--wait",
        "Block until speech finishes. Default is fire-and-forget: speech plays in a detached background process and the command returns immediately."
    )
    .option("--app <name>", "App profile to load (and required target for --save)")
    .option("--mute", "Mute (requires --save to persist)")
    .option("--unmute", "Unmute (requires --save to persist)")
    .option("--provider <name>", `TTS backend: ${pickedProviders().join(", ")} (defaults to profile or macos)`)
    .option(
        "--account <id|name>",
        `AI account whose key speaks (${toolCommand("ai config account list")}). Picks the provider when --provider is not given; a gate-only account asks ${toolCommand("ai gate")}.`
    )
    .option("--language <bcp47>", "Language hint (xai only; defaults to 'auto')")
    .option("--format <codec>", "Output codec: mp3 or wav")
    .option("--file <path>", "Read text from a file instead of args")
    .option(
        "--output <path>",
        "Write synthesized audio to a file instead of playing (macOS: AIFF; cloud: mp3/wav per --format). Blocks until written. Mute is ignored."
    )
    .option("--stream", "Force streaming path")
    .option("--no-stream", "Force REST/non-streaming path")
    .option("--model <id>", "Provider-specific model (e.g. tts-1, gpt-4o-mini-tts for openai)")
    .option("--save", "Persist explicitly-passed flags to the --app profile")
    .option(
        "--unset <fields>",
        "Comma-separated profile fields to ignore this run (or remove with --save)",
        parseVariadic,
        [] as string[]
    )
    .option("--wake", "For this message only: start the rented GPU of a copy when it sleeps. This costs money")
    .option(
        "--no-fallback",
        "Disable automatic fallback to macos TTS when a cloud provider fails (a file of --output never gets another voice)"
    )
    .option(
        "--logs",
        `Show the last 100 calls (who called, from where, what happened). Same as \`${toolCommand("say logs")}\`.`
    )
    .option("--stats", `Show call statistics. Same as \`${toolCommand("say stats")}\`.`)
    .action(async (messageParts: string[], opts: SayOptions, cmd: Command) => {
        if (opts.logs) {
            await showCallLogs({ limit: 100 });
            return;
        }

        if (opts.stats) {
            await showCallStats({});
            return;
        }

        const mgr = new SayConfigManager();

        if (opts.mute && opts.unmute) {
            out.error(pc.red("[say] --mute and --unmute are mutually exclusive."));
            process.exit(1);
        }

        const unsetList = validateUnsetFields(opts.unset ?? []);

        if (opts.voice === true) {
            await printVoiceList(opts.provider);
            return;
        }

        if ((opts.mute || opts.unmute) && !opts.save) {
            out.error(pc.red("[say] --mute / --unmute now require --save to persist."));
            out.error(pc.dim(`  e.g.: ${toolCommand("say", "--app", "claude", "--mute", "--save")}`));
            out.error(pc.dim(`  or:   ${toolCommand("say config")}   (interactive)`));
            process.exit(1);
        }

        const text = await resolveText(messageParts, opts.file);

        if (text !== null && hasNothingToSay(text)) {
            out.error(pc.red("[say] There are only cues in this text, and no word to speak."));
            process.exit(1);
        }

        const saveApp = opts.save ? await resolveSaveApp(opts.app, mgr) : undefined;
        const patch = opts.save ? buildPatchFromCLI(cmd, opts) : null;

        // Save-only invocation: --save without text. Persist and exit, do not speak,
        // do not enter interactive mode.
        if (opts.save && text == null) {
            const error = await saveProfile({
                mgr,
                app: saveApp as string,
                patch: patch as Partial<SayAppConfig>,
                unset: unsetList,
            });

            if (error) {
                out.error(pc.red(`[say] --account: ${error}`));
                process.exit(1);
            }

            out.println(pc.green(`[say] saved profile "${saveApp}"`));
            return;
        }

        // No text and no save: open the unified config TUI (TTY only).
        if (text == null) {
            if (!isInteractive()) {
                out.error(pc.red("[say] no message provided."));
                out.error(pc.dim(suggestCommand("tools say", { add: ["<message>"] })));
                process.exit(1);
            }

            await configCommand(mgr);
            return;
        }

        // If --save is requesting a mute change, don't short-circuit on the
        // existing mute state — otherwise --unmute --save / --unset mute --save
        // can never be persisted from a currently-muted profile.
        // --output still synthesizes (mute only silences speaker playback).
        const wantsMuteWrite = opts.save === true && (opts.unmute === true || unsetList.includes("mute"));
        const muted = !wantsMuteWrite && !opts.output && (await mgr.isMuted(opts.app));

        // Every call lands in the call log (`tools say logs`). The foreground process
        // writes the row with the caller's identity; the speaker writes the outcome
        // onto it. The detached speaker child knows the row by GENESIS_SAY_CALL_ID
        // and is the only process that skips the caller capture.
        const speakerCallId = env.tools.getSayCallId();
        const request: SayCallRequest = {
            id: speakerCallId ?? newCallId(),
            ts: Date.now(),
            text,
            argv: process.argv.slice(2),
            app: opts.app ?? null,
            pid: process.pid,
        };

        if (muted) {
            if (!speakerCallId) {
                tryRecordCall(request, await captureCallerContext(), "muted");
            }

            process.stderr.write("[say] muted\n");
            return;
        }

        // Fire-and-forget by default: speech is a notification, so callers
        // (e.g. editor announce hooks that `await` `tools say`) must not block
        // on the synth + audio playback. Re-spawn ourselves detached with
        // --wait so the child performs the (possibly network-bound for cloud
        // providers) synth + playback in its own process group, then return
        // immediately. --wait opts back into blocking; it is also the recursion
        // guard since this branch only triggers without it. --save / --output
        // run inline so confirmation text and the audio file are ready before exit.
        // The caller capture (two `ps` calls) runs AFTER the spawn so speech never
        // waits for it; both writes are upserts, so their order does not matter.
        if (!opts.wait && !opts.save && !opts.output) {
            spawnDetachedSpeaker(request.id);
            tryRecordCall(request, await captureCallerContext(), "started");
            await tellAboutVoice(opts, () => speakerWithAccount({ mgr, opts, unsetList }));
            await tellAboutRented({ mgr, opts, unsetList, text });
            return;
        }

        if (!speakerCallId) {
            tryRecordCall(request, await captureCallerContext(), "started");
        }

        // The account decides the provider, so it is found before the text overrides run. No key
        // is read here: a phrase routed to macos below must never cost a gate prompt.
        const speaker = await speakerWithAccount({ mgr, opts, unsetList });
        const { account, error: noAccount } = speaker;
        const effectiveForRun: EffectiveSettings = { ...speaker.settings };
        let provider: SayProvider = speaker.provider;
        let fallbackFrom: SayProvider | null = null;

        if (noAccount) {
            await withCallLog(request, async (setOutcome) => {
                setOutcome(failedSayOutcome({ provider, error: noAccount }));
            });
            out.error(pc.red(`[say] --account: ${noAccount}`));
            process.exit(1);
        }

        await tellAboutVoice(opts, async () => speaker);

        // Per-text provider override: route phrases like "Permission needed"
        // to a different provider (typically local macos) regardless of the
        // resolved profile. First substring match wins, case-insensitive.
        const overrides = await mgr.listTextOverrides();
        const lowerText = text.toLowerCase();
        const matchedOverride = overrides.find((o) => lowerText.includes(o.match.toLowerCase()));

        if (matchedOverride && matchedOverride.provider !== provider) {
            logger.debug(
                `[say] text override matched "${matchedOverride.match}" → provider ${provider} → ${matchedOverride.provider}`
            );
            provider = matchedOverride.provider;

            // Voice and model are provider-specific. A profile like
            // {provider: macos, voice: Samantha} routed to xai/openai would
            // try to synthesize "Samantha" on a cloud voice list — drop those
            // unless the user passed them explicitly on the CLI.
            if (!isFromCLI(cmd, "voice")) {
                effectiveForRun.voice = null;
            }

            if (!isFromCLI(cmd, "model")) {
                effectiveForRun.model = null;
            }
        }

        const stream = opts.stream === true ? true : opts.noStream === true ? false : undefined;
        const doneStatus = opts.output ? "written" : "spoken";
        // A message is better heard with any voice than not at all. A file is used later, by who asked for this voice.
        const mayFallBack = opts.fallback !== false && !opts.output;
        let exitCode = 0;

        await withCallLog(request, async (setOutcome) => {
            if (provider === "gpu") {
                const copy = effectiveForRun.voice ? sayVoiceOf(effectiveForRun.voice) : null;
                const rented = await speakCopy({
                    copy,
                    text,
                    opts,
                    language: effectiveForRun.language,
                    mayStandIn: mayFallBack,
                });

                if (rented.kind === "spoken") {
                    await deliverRented({ rented, opts, effective: effectiveForRun, text, copy: copy as SayVoice });
                    setOutcome({ status: doneStatus, provider, voice: effectiveForRun.voice, cacheHit: false });
                    return;
                }

                if (rented.kind === "refused") {
                    setOutcome(failedSayOutcome({ provider, voice: effectiveForRun.voice, error: rented.reason }));
                    out.error(pc.red(rented.line));
                    exitCode = 1;
                    return;
                }

                out.error(pc.yellow(rented.line));
                fallbackFrom = provider;
                provider = rented.standIn?.provider ?? "macos";
                effectiveForRun.voice = rented.standIn?.voice ?? null;
                effectiveForRun.model = rented.standIn?.model ?? null;
            }

            const speakingAccount = account !== null && account.provider === provider ? account : null;
            const credential = speakingAccount
                ? await checkSayAccountCredential({ account: speakingAccount, fallback: mayFallBack })
                : await checkSayCredential({ provider, fallback: mayFallBack });
            const { apiKey, accountId } = credential.kind === "ok" ? credential : {};

            if (credential.kind === "fail") {
                setOutcome(failedSayOutcome({ provider, error: credential.reason }));
                out.error(pc.red(credential.line));
                exitCode = 1;
                return;
            }

            if (credential.kind === "fallback") {
                out.error(pc.yellow(credential.line));
                fallbackFrom = provider;
                provider = "macos";

                if (!isFromCLI(cmd, "voice")) {
                    effectiveForRun.voice = null;
                }

                if (!isFromCLI(cmd, "model")) {
                    effectiveForRun.model = null;
                }
            }

            const booking = bookSpeech({ app: "say", provider, accountId, text });

            try {
                const { cacheHit } = await speakCached({
                    mgr,
                    text,
                    provider,
                    effective: effectiveForRun,
                    opts,
                    stream,
                    apiKey,
                    accountId: speakingAccount && apiKey ? speakingAccount.entry.id : undefined,
                    onRequest: booking.onRequest,
                });
                setOutcome({ status: doneStatus, provider, voice: effectiveForRun.voice, cacheHit, fallbackFrom });
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);

                if (isVoiceNotFoundError(message)) {
                    setOutcome(
                        failedSayOutcome({ provider, voice: effectiveForRun.voice, fallbackFrom, error: message })
                    );
                    out.error(pc.red(`[say] TTS failed: ${message}`));
                    await printVoiceList(provider);
                    exitCode = 1;
                    return;
                }

                // Cloud TTS is transient; macos is always available — drop provider-specific voice/model in the retry.
                if (provider === "macos" || !mayFallBack) {
                    setOutcome(
                        failedSayOutcome({ provider, voice: effectiveForRun.voice, fallbackFrom, error: message })
                    );
                    out.error(pc.red(`[say] TTS failed: ${message}`));
                    exitCode = 1;
                    return;
                }

                out.error(pc.yellow(`[say] ${provider} failed: ${message.slice(0, 200)}`));
                out.error(pc.yellow("[say] falling back to macos"));

                const macosRun: EffectiveSettings = { ...effectiveForRun, voice: null, model: null };

                try {
                    const { cacheHit } = await speakCached({
                        mgr,
                        text,
                        provider: "macos",
                        effective: macosRun,
                        opts,
                        stream,
                    });
                    setOutcome({
                        status: doneStatus,
                        provider: "macos",
                        cacheHit,
                        fallbackFrom: provider,
                        error: message,
                    });
                } catch (fallbackErr) {
                    const fmsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
                    setOutcome(
                        failedSayOutcome({
                            provider: "macos",
                            fallbackFrom: provider,
                            error: `${message}; macos: ${fmsg}`,
                        })
                    );
                    out.error(pc.red(`[say] macos fallback also failed: ${fmsg}`));
                    exitCode = 1;
                }
            } finally {
                await booking.done();
            }
        });

        if (exitCode !== 0) {
            process.exit(exitCode);
        }

        if (opts.save && saveApp && patch) {
            await changeSayProfile({
                app: saveApp,
                patch,
                account: typedAccount(speaker.asked),
                unset: unsetList,
                manager: mgr,
            });
            out.println(pc.green(`[say] saved profile "${saveApp}"`));
        }
    });

program
    .command("voices")
    .description("List voices grouped by provider (use root --provider to filter)")
    .action(async () => {
        const rootOpts = program.opts<SayOptions>();
        await printVoiceList(rootOpts.provider);
    });

program
    .command("models")
    .description("List downloadable TTS/STT models grouped by provider")
    .option("--task <task>", "Filter by task: tts | transcribe", "tts")
    .action(async (opts: { task?: string }) => {
        const task = (opts.task ?? "tts") as "tts" | "transcribe";
        const providerTypes = new Set<string>(getProvidersForTask(task).map((pr) => pr.type));
        providerTypes.add("local-hf");

        for (const provider of providerTypes) {
            const models = getModelsForTask(task, provider);

            if (models.length === 0) {
                continue;
            }

            out.println();
            out.println(pc.bold(pc.cyan(`[${provider}] ${task} models`)));
            const rows = models.map((m) => [m.id, m.name, m.description.slice(0, 80)]);
            out.println(formatTable(rows, ["ID", "Name", "Description"]));
        }

        out.println();
        out.println(pc.dim(`Download with: ${toolCommand("ai models download", "<id>")}`));
    });

registerCallLogCommands(program);
registerSyntaxCommand(program, async () => {
    const opts = program.opts<SayOptions>();

    if (!opts.voice && !opts.provider && !opts.account && !opts.app) {
        return null;
    }

    const mgr = new SayConfigManager();
    const { settings, provider, error } = await speakerWithAccount({ mgr, opts, unsetList: [] });
    const { voice, model = null } = settings;
    const problem = error ?? (voice ? await typedVoiceProblem({ provider, name: voice }) : null);

    if (problem) {
        out.error(pc.red(`[say] ${problem}`));
        process.exit(1);
    }

    const name = typeof opts.voice === "string" ? opts.voice : (voice ?? null);
    return { name, provider, model, typed: typedOptions(opts) };
});

/** The first word that is no option of `say` and no value of one: a command, or the message. */
function firstWord(args: string[]): string | undefined {
    for (let at = 0; at < args.length; at++) {
        if (!args[at].startsWith("-")) {
            return args[at];
        }

        const option = program.options.find(({ short, long }) => args[at] === short || args[at] === long);
        const takesNext = option?.required || (option?.optional && !args[at + 1]?.startsWith("-"));
        at += takesNext ? 1 : 0;
    }
}

const typedWords = process.argv.slice(2);

// They load the drivers that learn a voice, so only the calls that need them pay for that: `say voice …` and the help.
if (firstWord(typedWords) === "voice" || typedWords.some((arg) => arg === "--help" || arg === "-h")) {
    const { registerVoiceCommands } = await import("@genesiscz/utils/ai/voices/commands");
    const { offerMeetingVoices } = await import("@app/meetings/lib/offer-voice-source");
    offerMeetingVoices();
    registerVoiceCommands(program);
}

program
    .command("config")
    .description("Manage per-app TTS profiles (add/edit/delete) interactively")
    .action(async () => {
        if (!isInteractive()) {
            out.error(pc.red("[say] config requires a TTY."));
            out.error(pc.dim(suggestCommand("tools say", { add: ["--app", "<name>", "--save"] })));
            process.exit(1);
        }

        await configCommand(new SayConfigManager());
    });

// ============================================
// Helpers
// ============================================

interface EffectiveSettings {
    voice?: string | null;
    volume?: number | null;
    provider?: SayProvider | null;
    rate?: number | null;
    model?: string | null;
    format?: "mp3" | "wav" | null;
    language?: string | null;
    account?: string | null;
}

/**
 * Re-spawn this CLI detached with `--wait` appended so speech plays in a
 * background process that outlives the foreground command. `detached: true`
 * (POSIX `setsid`) plus fully-ignored stdio lets the child survive both this
 * process exiting and any SIGHUP the `tools` wrapper forwards. Preloads are
 * skipped — the say tool needs neither the sqlite-vec nor the solid-scope
 * preload — so the background process starts lean. Errors in the detached
 * child surface in the day-stamped log file (`@app/logger`), not on stderr
 * (which is intentionally ignored here). `callId` names the call-log row the
 * child reports its outcome to.
 */
function spawnDetachedSpeaker(callId: string): void {
    const child = Bun.spawn(
        [process.execPath, ...launcherConfigArgs(), import.meta.path, ...process.argv.slice(2), "--wait"],
        {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            detached: true,
            env: { ...env.getProcessEnv(), GENESIS_SAY_CALL_ID: callId },
        }
    );

    child.unref();
}

function validateUnsetFields(raw: string[]): SettableField[] {
    // Renamed from `out` to avoid shadowing the `@app/logger` `out` import
    // added by the console-sweep codemod (the `out.error(...)` calls below
    // use the imported writer, not this local accumulator).
    const fields: SettableField[] = [];

    for (const u of raw) {
        if (!isSettableField(u)) {
            out.error(pc.red(`[say] --unset: unknown field "${u}"`));
            out.error(pc.dim(`  valid: ${SETTABLE_FIELDS.join(", ")}`));
            process.exit(1);
        }

        fields.push(u);
    }

    return fields;
}

async function resolveText(messageParts: string[], filePath?: string): Promise<string | null> {
    if (filePath) {
        const abs = resolve(filePath);

        if (!existsSync(abs)) {
            out.error(pc.red(`[say] file not found: ${abs}`));
            process.exit(1);
        }

        return readFileSync(abs, "utf8");
    }

    if (messageParts.length === 0) {
        return null;
    }

    return messageParts.join(" ");
}

interface SpeakCachedArgs {
    mgr: SayConfigManager;
    text: string;
    provider: SayProvider;
    effective: EffectiveSettings;
    opts: SayOptions;
    stream?: boolean;
    /** The chosen account's key; absent means each engine walks its provider's accounts. */
    apiKey?: string;
    /** The chosen account's id, so its audio is cached apart from every other account's. */
    accountId?: string;
    /** Called for each request that went to a service; never for a cache hit. */
    onRequest?: SpeakOptions["onRequest"];
}

/**
 * Speak `text` with caching for repeated cloud-TTS phrases. Local macOS
 * provider always uses the standard `ai.speak` path (no cache, free). For
 * cloud providers, hash the request — on a hit, play the cached audio
 * directly; on a miss, synthesize, play, and record the miss so the Nth
 * occurrence persists.
 *
 * With `--output`, never plays: synthesizes (or serves cache), writes the
 * full buffer to the path, then returns. Streaming is ignored because a
 * complete file is required.
 *
 * Reports whether the audio came from the cache, for the call log.
 */
async function speakCached(args: SpeakCachedArgs): Promise<{ cacheHit: boolean }> {
    const { mgr, text, provider, effective, opts, stream, apiKey, accountId, onRequest } = args;
    const outputPath = opts.output ? resolve(opts.output) : undefined;

    // Bypass the cache when:
    //   - the voice is of this Mac (free), and nothing that a learned voice said stays after it is forgotten
    //   - the user explicitly asked for streaming — caching needs the whole
    //     buffer up front, which would silently negate `--stream` for cloud
    //     providers. Honor the flag instead.
    // `--output` needs a full buffer, so it never takes the stream-only path.
    if ((LOCAL_PROVIDERS.has(provider) || stream === true) && !outputPath) {
        await ai.speak(text, {
            provider,
            voice: effective.voice ?? undefined,
            language: effective.language ?? undefined,
            format: effective.format ?? undefined,
            rate: effective.rate ?? undefined,
            volume: effective.volume ?? undefined,
            stream,
            wait: opts.wait,
            model: effective.model ?? undefined,
            apiKey,
            onRequest,
        });

        return { cacheHit: false };
    }

    // This Mac + --output, or cloud (with optional cache): need the buffer.
    if (LOCAL_PROVIDERS.has(provider)) {
        const result = await ai.synthesize(text, {
            provider,
            voice: effective.voice ?? undefined,
            language: effective.language ?? undefined,
            format: effective.format ?? undefined,
            rate: effective.rate ?? undefined,
            model: effective.model ?? undefined,
            apiKey,
        });

        if (provider === "macos") {
            writeAudioFile(outputPath as string, result.audio, result.contentType);
        } else {
            await writeVoiceFile(outputPath as string, result, { ...effective, provider });
        }

        tellAboutCues({ text, note: result.note, provider, model: effective.model });

        return { cacheHit: false };
    }

    const { threshold, maxBytes, ttlMs, audioTtlMs } = await mgr.getCacheSettings();
    const cache = new SayAudioCache({
        dir: getSayStorage().getCacheDir(),
        threshold,
        maxBytes,
        ttlMs,
        audioTtlMs,
    });
    const params = {
        text,
        provider,
        voice: effective.voice,
        model: effective.model,
        rate: effective.rate,
        language: effective.language,
        format: effective.format,
        account: accountId ?? null,
    };

    // Cache I/O is best-effort — if reading the index fails (e.g. corrupted
    // JSON, disk error mid-stale-cleanup) we'd rather synthesize fresh than
    // abort speech.
    let hit: ReturnType<typeof cache.get> = null;

    try {
        hit = cache.get(params);
    } catch (err) {
        logger.warn(`[say/cache] get() failed, treating as miss: ${err}`);
    }

    if (hit) {
        logger.debug(`[say] cache hit (${provider}, ${hit.audio.byteLength}B)`);

        if (outputPath) {
            await writeVoiceFile(outputPath, hit, params);
            return { cacheHit: true };
        }

        await playBuffer(hit.audio, hit.contentType, {
            volume: effective.volume ?? undefined,
            wait: opts.wait,
        });
        return { cacheHit: true };
    }

    // Miss: synthesize fresh, play the buffer, record the miss (with audio so
    // it persists once the threshold is crossed). We use synthesize+playBuffer
    // instead of ai.speak so we always have the buffer in hand for caching,
    // regardless of length-based stream/buffer routing in the synthesizer.
    const result = await ai.synthesize(text, {
        provider,
        voice: effective.voice ?? undefined,
        language: effective.language ?? undefined,
        format: effective.format ?? undefined,
        rate: effective.rate ?? undefined,
        model: effective.model ?? undefined,
        apiKey,
        onRequest,
    });

    // recordMiss writes to disk synchronously — wrap so a cache-write failure
    // (ENOSPC, permission, etc.) doesn't drop the audio the user just paid
    // an API call to synthesize.
    try {
        cache.recordMiss(params, result.audio, result.contentType);
    } catch (err) {
        logger.warn(`[say/cache] recordMiss() failed, audio not cached: ${err}`);
    }

    if (outputPath) {
        await writeVoiceFile(outputPath, result, params);
        tellAboutCues({ text, note: result.note, provider, model: effective.model });
        return { cacheHit: false };
    }

    await playBuffer(result.audio, result.contentType, {
        volume: effective.volume ?? undefined,
        wait: opts.wait,
    });

    if (result.note) {
        logger.info({ provider, note: result.note }, "[say] the voice left something out");
        out.println(`[say] ${result.note}`);
    }

    return { cacheHit: false };
}

/** MIME → preferred extension when the user path has none. */
const CONTENT_TYPE_EXT: Record<string, string> = {
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/aiff": ".aiff",
    "audio/x-aiff": ".aiff",
};

/**
 * Write TTS bytes to disk. Creates parent directories. If `path` has no
 * extension, appends one derived from `contentType`. Does not convert
 * codecs — macos always yields AIFF; cloud yields mp3/wav per `--format`.
 */
/** A cloud voice in a file can go into a movie, and its terms go with its sound. The one of macOS is noted where it is made. */
async function writeVoiceFile(
    path: string,
    { audio, contentType }: { audio: Buffer; contentType: string },
    { provider, model, voice }: { provider: string; model?: string | null; voice?: string | null }
): Promise<void> {
    const file = writeAudioFile(path, audio, contentType);

    try {
        await rememberVoice({ path: file, provider, model: model ?? "", name: voice ?? "", scope: null });
    } catch (error) {
        logger.warn({ error, path: file }, "[say] the sound of this voice could not be noted");
    }
}

function writeAudioFile(path: string, audio: Buffer, contentType: string): string {
    let dest = path;
    const preferred = CONTENT_TYPE_EXT[contentType.toLowerCase()];

    if (!extname(dest) && preferred) {
        dest = `${dest}${preferred}`;
    }

    const parent = dirname(dest);

    if (parent && parent !== ".") {
        mkdirSync(parent, { recursive: true });
    }

    writeFileSync(dest, audio);

    const ext = extname(dest).toLowerCase();
    if (preferred && ext && ext !== preferred) {
        out.println(
            pc.yellow(
                `[say] wrote ${dest} (${audio.byteLength}B, ${contentType}) — extension ${ext} does not match payload; use ${preferred} for this provider/format`
            )
        );
        return dest;
    }

    out.println(pc.green(`[say] wrote ${dest} (${audio.byteLength}B, ${contentType})`));
    return dest;
}

function isVoiceNotFoundError(message: string): boolean {
    return /\b404\b/.test(message) || /voice .* not found/i.test(message);
}

async function resolveSaveApp(app: string | undefined, mgr: SayConfigManager): Promise<string> {
    if (app) {
        return app;
    }

    if (!isInteractive()) {
        out.error(pc.red("[say] --save requires --app <name> in non-interactive mode."));
        out.error(pc.dim(suggestCommand("tools say", { add: ["--app", "<name>"] })));
        process.exit(1);
    }

    const apps = await mgr.listApps();
    const NEW_APP = "__new__";

    const choice = await p.select({
        message: "Save to which app profile?",
        options: [
            ...apps.map((a) => ({ value: a.name, label: a.name })),
            { value: NEW_APP, label: pc.cyan("+ new app") },
        ],
        cancel: "back",
    });

    if (p.isCancel(choice)) {
        p.cancel("Cancelled");
        process.exit(1);
    }

    if (choice !== NEW_APP) {
        return String(choice);
    }

    const name = await p.text({
        message: "New app name:",
        validate(v: string | undefined) {
            if (!v) {
                return "Name required";
            }

            if (v === DEFAULT_APP_NAME) {
                return `"${DEFAULT_APP_NAME}" is reserved`;
            }

            if (apps.some((a) => a.name === v)) {
                return `"${v}" already exists`;
            }
        },
        cancel: "back",
    });

    if (p.isCancel(name)) {
        p.cancel("Cancelled");
        process.exit(1);
    }

    return String(name);
}

function isFromCLI(cmd: Command, key: string): boolean {
    return cmd.getOptionValueSource(key) === "cli";
}

function buildPatchFromCLI(cmd: Command, opts: SayOptions): Partial<SayAppConfig> {
    const patch: Partial<SayAppConfig> = {};

    if (isFromCLI(cmd, "voice") && typeof opts.voice === "string") {
        patch.voice = opts.voice;
    }

    if (isFromCLI(cmd, "volume") && opts.volume != null) {
        patch.volume = normalizeVolume(opts.volume);
    }

    if (isFromCLI(cmd, "provider") && opts.provider) {
        patch.provider = opts.provider;
    }

    if (isFromCLI(cmd, "rate") && opts.rate != null) {
        patch.rate = opts.rate;
    }

    if (isFromCLI(cmd, "model") && opts.model) {
        patch.model = opts.model;
    }

    if (isFromCLI(cmd, "format") && opts.format) {
        patch.format = opts.format;
    }

    if (isFromCLI(cmd, "language") && opts.language) {
        patch.language = opts.language;
    }

    if (isFromCLI(cmd, "account") && opts.account) {
        patch.account = opts.account;
    }

    if (isFromCLI(cmd, "mute") && opts.mute) {
        patch.mute = true;
    } else if (isFromCLI(cmd, "unmute") && opts.unmute) {
        patch.mute = false;
    }

    return patch;
}

const findAccount = (selector: string): Promise<SayAccount | Error> =>
    findSayAccount(selector).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))));

const typedAccount = (asked: SayAccount | null | undefined) =>
    asked ? { id: asked.entry.id, name: asked.entry.name, provider: asked.provider } : undefined;

/** Saves what was typed, or says why the account in it cannot be used, and then nothing is saved. */
async function saveProfile(args: {
    mgr: SayConfigManager;
    app: string;
    patch: Partial<SayAppConfig>;
    unset: SettableField[];
}): Promise<string | null> {
    const { mgr: manager, app, patch, unset } = args;
    const found = patch.account ? await findAccount(patch.account) : null;

    if (found instanceof Error) {
        return found.message;
    }

    try {
        await changeSayProfile({ app, patch, account: typedAccount(found), unset, manager });
        return null;
    } catch (err) {
        logger.warn({ err, app }, "[say] the profile was not saved");
        return err instanceof Error ? err.message : String(err);
    }
}

/** The speaker in the background has no terminal, so the call itself says that a typed voice is not there. */
async function tellAboutVoice(opts: SayOptions, speaker: () => ReturnType<typeof speakerWithAccount>): Promise<void> {
    if (typeof opts.voice !== "string") {
        return;
    }

    const { settings, provider, error } = await speaker();
    const { voice } = settings;
    // Without its account nobody speaks, and the speaker says that itself.
    const problem = voice && !error ? await typedVoiceProblem({ provider, name: voice }) : null;

    if (problem) {
        out.error(pc.yellow(`[say] ${problem} Another voice speaks.`));
    }
}

/** What a copy on a rented GPU answers; a copy that is gone is spoken by macOS. */
async function speakCopy({
    copy,
    text,
    opts,
    language,
    mayStandIn,
}: {
    copy: SayVoice | null;
    text: string;
    opts: SayOptions;
    language?: string | null;
    mayStandIn: boolean;
}): Promise<RentedSpeech> {
    if (!copy) {
        const reason = "The copy for the rented GPU is not on this Mac";
        return mayStandIn
            ? { kind: "stand-in", standIn: null, line: `[say] ${reason}, so macOS speaks.`, reason }
            : { kind: "refused", line: `[say] ${reason}.`, reason };
    }

    // He asked for the GPU by name, so a yes that is missing is asked for. Else the voice of this Mac speaks and says so.
    if (opts.wake === true || !mayStandIn) {
        const send = await copySend(copy.id);

        if (send.kind === "ask") {
            const answer = await askToSend(send.question, { say: (line) => out.error(pc.dim(`[say] ${line}`)) });

            if (!answer.ok) {
                out.error(pc.yellow(`[say] ${answer.why}`));
            }
        }
    }

    let shownAt = 0;
    return withInterrupt((signal) =>
        speakRented({
            voice: copy,
            text,
            wake: opts.wake === true,
            mayStandIn,
            language,
            app: "say",
            signal,
            progress: (_share, words) => {
                if (Date.now() - shownAt > 15_000) {
                    shownAt = Date.now();
                    out.error(pc.dim(`[say] ${words}`));
                }
            },
        })
    );
}

async function deliverRented({
    rented,
    opts,
    effective,
    text,
    copy,
}: {
    rented: Extract<RentedSpeech, { kind: "spoken" }>;
    opts: SayOptions;
    effective: EffectiveSettings;
    text: string;
    copy: SayVoice;
}): Promise<void> {
    if (rented.note) {
        tellAboutCues({ text, note: rented.note, provider: "gpu", model: copy.model });
    }

    if (opts.output) {
        await writeVoiceFile(resolve(opts.output), rented, { provider: "gpu", model: copy.model, voice: copy.voice });
        return;
    }

    await playBuffer(rented.audio, rented.contentType, { volume: effective.volume ?? undefined, wait: opts.wait });
}

/** The speaker in the background has no terminal, so the call itself says that the rented GPU will not speak. */
async function tellAboutRented({
    mgr,
    opts,
    unsetList,
    text,
}: {
    mgr: SayConfigManager;
    opts: SayOptions;
    unsetList: SettableField[];
    text: string;
}): Promise<void> {
    const { settings, provider } = await speakerWithAccount({ mgr, opts, unsetList });

    if (provider !== "gpu" || !settings.voice) {
        return;
    }

    const lower = text.toLowerCase();

    if ((await mgr.listTextOverrides()).some((override) => lower.includes(override.match.toLowerCase()))) {
        return;
    }

    const copy = sayVoiceOf(settings.voice);
    const line = copy ? await rentedNotice(copy, { wake: opts.wake === true }) : null;

    if (line) {
        out.error(pc.yellow(line));
    }
}

/** The settings of this message with the account that speaks, which decides the provider. No key is read. */
async function speakerWithAccount(args: { mgr: SayConfigManager; opts: SayOptions; unsetList: SettableField[] }) {
    const { effective, asked, error } = await chooseSpeaker(args);
    const speaker = await accountSpeaker({
        settings: effective,
        asked,
        unfit: error,
        typed: args.opts,
        find: findAccount,
    });
    return { ...speaker, asked };
}

/** The settings of this message, and the account that was typed. `error`: that account is not there or does not fit the voice. */
async function chooseSpeaker(args: {
    mgr: SayConfigManager;
    opts: SayOptions;
    unsetList: SettableField[];
}): Promise<{ effective: EffectiveSettings; asked: SayAccount | null; error: string | null }> {
    const { mgr, opts, unsetList } = args;
    const found = opts.account ? await findAccount(opts.account) : null;
    const asked = found instanceof Error ? null : found;
    const typed = {
        voice: typeof opts.voice === "string" ? opts.voice : undefined,
        provider: opts.provider,
        account: typedAccount(asked),
        dropsVoice: unsetList.includes("voice") || unsetList.includes("provider"),
    };

    try {
        const speaker = await saySpeaker({ app: opts.app, typed, manager: mgr });
        const error = found instanceof Error ? found.message : null;
        return { effective: settingsOf({ ...speaker, opts, unsetList }), asked, error };
    } catch (err) {
        const { profile } = await saySpeaker({ app: opts.app, manager: mgr });
        const error = err instanceof Error ? err.message : String(err);
        return { effective: settingsOf({ profile, learned: null, opts, unsetList }), asked, error };
    }
}

function settingsOf(args: {
    profile: SayAppConfig;
    learned: SayVoice | null;
    opts: SayOptions;
    unsetList: SettableField[];
}): EffectiveSettings {
    const { learned, opts, unsetList } = args;
    const profile = { ...args.profile };

    for (const f of unsetList) {
        delete profile[f];
    }

    const effective: EffectiveSettings = {
        voice: typeof opts.voice === "string" ? opts.voice : (profile.voice ?? null),
        volume: opts.volume != null ? normalizeVolume(opts.volume) : (profile.volume ?? null),
        provider: opts.provider ?? profile.provider ?? null,
        rate: opts.rate ?? profile.rate ?? null,
        model: opts.model ?? profile.model ?? null,
        format: opts.format ?? profile.format ?? null,
        language: opts.language ?? profile.language ?? null,
        account: opts.account ?? profile.account ?? null,
    };

    if (!learned) {
        return effective;
    }

    // The voice of a person knows its provider and its account. What a profile says about another one does not fit it.
    const { voice, provider, model, account } = learned;
    return { ...effective, voice, provider, model, account, language: opts.language ?? "auto" };
}

async function printVoiceList(filter?: SayProvider): Promise<void> {
    const grouped = await Synthesizer.create({ provider: "any" }).then((s) =>
        s.listVoices(filter ? { provider: filter as AIProviderType } : undefined)
    );

    for (const [providerType, voices] of Object.entries(grouped)) {
        const picked = pickedProviders().find((id) => id === providerType);
        const label = picked ? PICKED_PROVIDERS[picked].title : providerType;
        out.println();
        out.println(pc.bold(pc.cyan(`[${label}] (${voices.length} voices)`)));

        if (voices.length === 0) {
            out.error(pc.dim("  (no voices)"));
            continue;
        }

        const rows = voices.map((v) => [v.id, v.name, v.locale ?? "", (v.description ?? "").slice(0, 60)]);
        out.println(formatTable(rows, ["ID", "Name", "Locale", "Description"]));
    }
}

async function main(): Promise<void> {
    await runTool(program, { tool: "say" });
}

// Top-level await keeps the event loop alive for the full synth path.
// A floating `main()` lets Bun exit early during `ai.synthesize` (Bun.spawn
// for `say -o` does not always hold a process ref the way `say` playback does).
await main();

// ============================================
// `tools say config` — unified app/profile manager
// ============================================

async function configCommand(mgr: SayConfigManager): Promise<void> {
    p.intro(pc.bgCyan(pc.black(` ${toolCommand("say config")} `)));

    while (true) {
        const apps = await mgr.listApps();
        const globalMute = await mgr.getGlobalMute();

        const overrideCount = (await mgr.listTextOverrides()).length;

        const action = await p.select({
            message: `What next? ${pc.dim(`(${apps.length} app${apps.length === 1 ? "" : "s"}, ${overrideCount} override${overrideCount === 1 ? "" : "s"}, global mute: ${globalMute ? "ON" : "off"})`)}`,
            options: [
                { value: "speak", label: "Speak text (test)", hint: "speak with a chosen profile" },
                { value: "edit", label: "Edit an app profile", hint: "or create a new one" },
                { value: "list", label: "List apps with resolved settings" },
                { value: "delete", label: "Delete an app profile" },
                { value: "voices", label: "List available voices" },
                {
                    value: "overrides",
                    label: `Manage text overrides (${overrideCount})`,
                    hint: "route phrases to a specific provider",
                },
                { value: "global-mute", label: `Toggle global mute (currently ${globalMute ? "ON" : "off"})` },
                { value: "exit", label: "Exit" },
            ],
            cancel: "back",
        });

        if (p.isCancel(action) || action === "exit") {
            p.outro(pc.green("Done"));
            return;
        }

        switch (action) {
            case "speak":
                await speakActionTUI(mgr);
                break;
            case "edit":
                await pickAndEditAppTUI(mgr);
                break;
            case "list":
                await listAppsTUI(mgr);
                break;
            case "delete":
                await deleteAppTUI(mgr);
                break;
            case "voices":
                await printVoiceList();
                break;
            case "overrides":
                await manageTextOverridesTUI(mgr);
                break;
            case "global-mute":
                await mgr.setGlobalMute(!globalMute);
                p.log.success(`Global mute: ${!globalMute ? "ON" : "off"}`);
                break;
        }
    }
}

async function manageTextOverridesTUI(mgr: SayConfigManager): Promise<void> {
    const overrides = await mgr.listTextOverrides();

    if (overrides.length > 0) {
        p.log.info("Current overrides:");

        for (const [i, o] of overrides.entries()) {
            out.println(`  ${pc.dim(`${i + 1}.`)} "${o.match}" → ${pc.cyan(o.provider)}`);
        }
    } else {
        p.log.info("No text overrides configured.");
    }

    const action = await p.select({
        message: "What next?",
        options: [
            { value: "add", label: "+ Add override" },
            ...(overrides.length > 0 ? [{ value: "remove", label: "− Remove override" }] : []),
            { value: "back", label: "← Back" },
        ],
        cancel: "back",
    });

    if (p.isCancel(action) || action === "back") {
        return;
    }

    if (action === "add") {
        const match = await p.text({
            message: "Substring to match (case-insensitive)",
            placeholder: "Permission needed",
            validate: (v) => (v == null || v.trim().length === 0 ? "Cannot be empty" : undefined),
            cancel: "back",
        });

        if (p.isCancel(match)) {
            return;
        }

        const provider = await p.select<SayProvider>({
            message: "Route to which provider?",
            options: pickedProviders().map((id) => ({ value: id, label: `${id} (${PICKED_PROVIDERS[id].about})` })),
            cancel: "back",
        });

        if (p.isCancel(provider)) {
            return;
        }

        await mgr.addTextOverride({ match: match.trim(), provider });
        p.log.success(`Added: "${match.trim()}" → ${provider}`);
        return;
    }

    if (action === "remove") {
        const idx = await p.select<number>({
            message: "Which override to remove?",
            options: overrides.map((o, i) => ({
                value: i,
                label: `"${o.match}" → ${o.provider}`,
            })),
            cancel: "back",
        });

        if (p.isCancel(idx)) {
            return;
        }

        await mgr.removeTextOverride(idx);
        p.log.success("Removed.");
    }
}

const NEW_APP_SENTINEL = "__new__";

async function pickAndEditAppTUI(mgr: SayConfigManager): Promise<void> {
    const apps = await mgr.listApps();

    const target = await p.select({
        message: "Which profile?",
        options: [
            ...apps.map((a) => ({
                value: a.name,
                label: a.name + (a.name === DEFAULT_APP_NAME ? pc.dim(" (base)") : ""),
                hint: appPickerHint(a),
            })),
            { value: NEW_APP_SENTINEL, label: pc.cyan("+ new app") },
        ],
        cancel: "back",
    });

    if (p.isCancel(target)) {
        return;
    }

    if (target === NEW_APP_SENTINEL) {
        const name = await promptNewAppName(apps);

        if (name == null) {
            return;
        }

        await mgr.upsertApp({ name });
        p.log.success(`Created profile "${name}"`);
        await editAppFields(mgr, name);
        return;
    }

    await editAppFields(mgr, String(target));
}

function appPickerHint(a: SayAppConfig): string {
    const bits: string[] = [];

    if (a.voice) {
        bits.push(`voice=${a.voice}`);
    }

    if (a.volume != null) {
        bits.push(`vol=${Math.round(a.volume * 100)}%`);
    }

    if (a.provider) {
        bits.push(a.provider);
    }

    if (a.mute) {
        bits.push("muted");
    }

    return bits.join(" · ");
}

async function promptNewAppName(apps: SayAppConfig[]): Promise<string | null> {
    const name = await p.text({
        message: "App name:",
        validate(v: string | undefined) {
            if (!v) {
                return "Name required";
            }

            if (v === DEFAULT_APP_NAME) {
                return `"${DEFAULT_APP_NAME}" is reserved`;
            }

            if (apps.some((a) => a.name === v)) {
                return `"${v}" already exists — pick "Edit" instead`;
            }
        },
        cancel: "back",
    });

    if (p.isCancel(name)) {
        return null;
    }

    return String(name);
}

async function speakActionTUI(mgr: SayConfigManager): Promise<void> {
    const apps = await mgr.listApps();

    const appChoice = await p.select({
        message: "Speak with which profile?",
        options: apps.map((a) => ({
            value: a.name,
            label: a.name + (a.name === DEFAULT_APP_NAME ? pc.dim(" (base)") : ""),
            hint: appPickerHint(a),
        })),
        cancel: "back",
    });

    if (p.isCancel(appChoice)) {
        return;
    }

    const text = await p.text({
        message: "Text to speak:",
        placeholder: "Hello world",
        defaultValue: "Hello world",
        cancel: "back",
    });

    if (p.isCancel(text)) {
        return;
    }

    const s = p.spinner();
    s.start("Speaking...");
    try {
        await speakWithProfile({
            text: String(text),
            app: String(appChoice) === DEFAULT_APP_NAME ? undefined : String(appChoice),
            wait: true,
        });
        s.stop("Done");
    } catch (err) {
        s.stop(pc.red("Failed"));
        p.log.error(err instanceof Error ? err.message : String(err));
    }
}

async function listAppsTUI(mgr: SayConfigManager): Promise<void> {
    const apps = await mgr.listApps();
    const rows: string[][] = [];

    for (const a of apps) {
        const eff = a.name === DEFAULT_APP_NAME ? a : await mgr.resolveApp(a.name);
        rows.push([
            a.name + (a.name === DEFAULT_APP_NAME ? pc.dim(" (base)") : ""),
            eff.voice ?? pc.dim("(auto)"),
            eff.volume != null ? `${Math.round(eff.volume * 100)}%` : pc.dim("(default)"),
            eff.provider ?? pc.dim("(macos)"),
            a.mute ? pc.red("muted") : pc.green("active"),
        ]);
    }

    out.println(formatTable(rows, ["App", "Voice", "Volume", "Provider", "Mute"]));
}

/**
 * Sequential single-pass editor: cycles through every settable field once,
 * accepts ⏎ to keep / "-" to inherit / a value to set, then commits all
 * changes atomically after a confirm. Cancelling at any prompt aborts with
 * no writes.
 */
async function editAppFields(mgr: SayConfigManager, app: string): Promise<void> {
    const profile = (await mgr.getApp(app)) ?? { name: app };
    renderProfileHeader(app, profile);

    const patch: Partial<SayAppConfig> = {};
    const clearList: SettableField[] = [];

    for (const field of SETTABLE_FIELDS) {
        const decision = await promptField(field, profile);

        if (decision === "cancel") {
            p.log.info(pc.dim("Cancelled — no changes saved."));
            return;
        }

        if (decision === "keep") {
            continue;
        }

        if (decision.kind === "clear") {
            clearList.push(field);
            continue;
        }

        Object.assign(patch, decision.patch);
    }

    if (Object.keys(patch).length === 0 && clearList.length === 0) {
        p.log.info(pc.dim("Nothing changed."));
        return;
    }

    p.log.message(buildSummary(patch, clearList));

    const confirmed = await p.confirm({ message: "Save changes?", initialValue: true, cancel: "back" });

    if (p.isCancel(confirmed) || !confirmed) {
        p.log.info(pc.dim("Cancelled — no changes saved."));
        return;
    }

    const error = await saveProfile({ mgr, app, patch, unset: clearList });

    if (error) {
        p.log.error(`Nothing was saved: ${error}`);
        return;
    }

    p.log.success(`Saved "${app}".`);
}

function renderProfileHeader(app: string, profile: SayAppConfig): void {
    const rows = SETTABLE_FIELDS.map((f) => [f, formatFieldValue(profile, f)]);
    out.println();
    out.println(pc.bold(`Edit "${app}"`));
    out.println(formatTable(rows, ["Field", "Current"]));
    out.println(pc.dim("  ⏎ keep  ·  - inherit (clear)  ·  any value to set"));
    out.println();
}

function formatFieldValue(profile: SayAppConfig, field: SettableField): string {
    const v = profile[field];

    if (v === undefined || v === null) {
        return pc.dim("(inherit)");
    }

    if (field === "volume" && typeof v === "number") {
        return `${Math.round(v * 100)}%`;
    }

    return String(v);
}

type FieldDecision = "keep" | "cancel" | { kind: "clear" } | { kind: "set"; patch: Partial<SayAppConfig> };

const KEEP = "__keep__";
const CLEAR = "__clear__";

async function promptField(field: SettableField, profile: SayAppConfig): Promise<FieldDecision> {
    if (field === "mute") {
        return promptMute(profile);
    }

    if (field === "provider") {
        return promptEnum(field, profile, pickedProviders());
    }

    if (field === "format") {
        return promptEnum(field, profile, ["mp3", "wav"]);
    }

    return promptText(field, profile);
}

async function promptMute(profile: SayAppConfig): Promise<FieldDecision> {
    const current = profile.mute === null || profile.mute === undefined ? "(inherit)" : String(profile.mute);
    const choice = await p.select({
        message: `mute  [${current}]`,
        options: [
            { value: KEEP, label: "Keep" },
            { value: "true", label: "Mute" },
            { value: "false", label: "Unmute" },
            { value: CLEAR, label: pc.dim("Inherit (clear)") },
        ],
        initialValue: KEEP,
        cancel: "back",
    });

    if (p.isCancel(choice)) {
        return "cancel";
    }

    if (choice === KEEP) {
        return "keep";
    }

    if (choice === CLEAR) {
        return { kind: "clear" };
    }

    return { kind: "set", patch: { mute: choice === "true" } };
}

async function promptEnum(
    field: "provider" | "format",
    profile: SayAppConfig,
    values: readonly string[]
): Promise<FieldDecision> {
    const current = formatFieldValue(profile, field);
    const choice = await p.select({
        message: `${field}  [${current}]`,
        options: [
            { value: KEEP, label: "Keep" },
            { value: CLEAR, label: pc.dim("Inherit (clear)") },
            ...values.map((v) => ({ value: v, label: v })),
        ],
        initialValue: KEEP,
        cancel: "back",
    });

    if (p.isCancel(choice)) {
        return "cancel";
    }

    if (choice === KEEP) {
        return "keep";
    }

    if (choice === CLEAR) {
        return { kind: "clear" };
    }

    if (field === "provider") {
        return { kind: "set", patch: { provider: choice as SayProvider } };
    }

    return { kind: "set", patch: { format: choice as "mp3" | "wav" } };
}

async function promptText(field: SettableField, profile: SayAppConfig): Promise<FieldDecision> {
    const current = formatFieldValue(profile, field);
    const input = await p.text({
        message: `${field}  [${current}]`,
        placeholder: "⏎ keep  ·  - inherit  ·  value to set",
        defaultValue: "",
        validate(v: string | undefined) {
            if (!v || v === "-") {
                return;
            }

            if (field === "volume" || field === "rate") {
                const n = Number.parseFloat(v);

                if (Number.isNaN(n) || n < 0) {
                    return "Must be a non-negative number";
                }
            }
        },
        cancel: "back",
    });

    if (p.isCancel(input)) {
        return "cancel";
    }

    const raw = String(input);

    if (raw === "") {
        return "keep";
    }

    if (raw === "-") {
        return { kind: "clear" };
    }

    if (field === "volume") {
        return { kind: "set", patch: { volume: normalizeVolume(Number.parseFloat(raw)) } };
    }

    if (field === "rate") {
        return { kind: "set", patch: { rate: Number.parseFloat(raw) } };
    }

    if (field === "voice") {
        return { kind: "set", patch: { voice: raw } };
    }

    if (field === "model") {
        return { kind: "set", patch: { model: raw } };
    }

    if (field === "language") {
        return { kind: "set", patch: { language: raw } };
    }

    if (field === "account") {
        return { kind: "set", patch: { account: raw } };
    }

    return "keep";
}

function buildSummary(patch: Partial<SayAppConfig>, clearList: SettableField[]): string {
    const parts: string[] = [];
    const changed = Object.keys(patch);

    if (changed.length > 0) {
        const formatted = changed.map((k) => `${k}=${formatPatchValue(patch, k as keyof SayAppConfig)}`);
        parts.push(`${pc.green("changed:")} ${formatted.join(", ")}`);
    }

    if (clearList.length > 0) {
        parts.push(`${pc.yellow("cleared:")} ${clearList.join(", ")}`);
    }

    return parts.join("   ");
}

function formatPatchValue(patch: Partial<SayAppConfig>, key: keyof SayAppConfig): string {
    const v = patch[key];

    if (key === "volume" && typeof v === "number") {
        return `${Math.round(v * 100)}%`;
    }

    return String(v);
}

async function deleteAppTUI(mgr: SayConfigManager): Promise<void> {
    const apps = (await mgr.listApps()).filter((a) => a.name !== DEFAULT_APP_NAME);

    if (apps.length === 0) {
        p.log.info("No deletable apps (the default profile is non-removable).");
        return;
    }

    const target = await p.select({
        message: "Delete which profile?",
        options: apps.map((a) => ({ value: a.name, label: a.name })),
        cancel: "back",
    });

    if (p.isCancel(target)) {
        return;
    }

    const confirmed = await p.confirm({
        message: `Really delete "${target}"? This cannot be undone.`,
        initialValue: false,
        cancel: "back",
    });

    if (p.isCancel(confirmed) || !confirmed) {
        return;
    }

    await mgr.deleteApp(String(target));
    p.log.success(`Deleted "${target}"`);
}
