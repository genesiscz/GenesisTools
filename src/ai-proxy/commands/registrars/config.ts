import { runConfigDetect, runConfigInit, runConfigSet, runConfigShow } from "@app/ai-proxy/commands/config";
import { runConfigMenu, runSetupCloudflaredTunnel } from "@app/ai-proxy/commands/config-wizard";
import { THINKING_MODES } from "@app/ai-proxy/lib/thinking-config";
import type { CursorTranslationMode, PublicExposureMode } from "@app/ai-proxy/lib/types";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { Command } from "commander";

const TRANSLATE_MODES: readonly CursorTranslationMode[] = ["auto", "on", "off"];
const EXPOSURE_MODES: readonly PublicExposureMode[] = ["none", "cloudflared", "tailscale", "custom"];
const BOOLEAN_WORDS = ["true", "false"] as const;

export function register(program: Command): void {
    const configCmd = program
        .command("config")
        .description("Manage ai-proxy config (interactive menu when run without subcommand)")
        .action(async () => {
            await runConfigMenu();
        });

    configCmd
        .command("setup-tunnel")
        .description("Interactive cloudflared tunnel setup for Cursor (public URL)")
        .action(async () => {
            await runSetupCloudflaredTunnel();
        });

    configCmd
        .command("detect")
        .description("Detect local Grok, GitHub Copilot, and API keys")
        .action(async () => {
            await runConfigDetect();
        });

    configCmd
        .command("init")
        .description("Initialize config from detected accounts")
        .option("--append", "Add detected providers the config has no account for, leaving existing accounts untouched")
        .action(async (options: { append?: boolean }) => {
            await runConfigInit(options);
        });

    configCmd
        .command("show")
        .description("Show current config (redacted)")
        .action(async () => {
            await runConfigShow();
        });

    configCmd
        .command("set")
        .description("Update config values")
        .option("--port <number>", "Listen port", (value) => Number.parseInt(value, 10))
        .option("--proxy-key <key>", "Proxy API key")
        .option("--translate [mode]", "Cursor translation mode: auto|on|off")
        .option("--thinking [mode]", "Thinking presentation: raw|cursor|folded")
        .option("--public-hostname <host>", "Public hostname for Cursor, e.g. proxy.example.dev")
        .option("--public-base-path <path>", "URL prefix on hostname, e.g. /ai")
        .option("--exposure-mode [mode]", "none|cloudflared|tailscale|custom")
        .option("--public-base-url <url>", "Custom Cursor base URL (…/v1) when mode=custom")
        .option("--tunnel-name <name>", "cloudflared tunnel name")
        .option("--cloudflared-config <path>", "Path to cloudflared config.yml")
        .option("--cloudflared-auto-start [bool]", "Start tunnel on up (true|false)")
        .action(async (options) => {
            const enumFlag = { tool: toolCommand("ai-proxy", "config", "set"), subcommand: ["config", "set"] };
            const translate = await pickEnumFlag({
                ...enumFlag,
                flag: "--translate",
                given: options.translate,
                values: TRANSLATE_MODES,
            });
            if (translate === null) {
                return;
            }

            const thinking = await pickEnumFlag({
                ...enumFlag,
                flag: "--thinking",
                given: options.thinking,
                values: THINKING_MODES,
            });
            if (thinking === null) {
                return;
            }

            const exposureMode = await pickEnumFlag({
                ...enumFlag,
                flag: "--exposure-mode",
                given: options.exposureMode,
                values: EXPOSURE_MODES,
            });
            if (exposureMode === null) {
                return;
            }

            const autoStart = await pickEnumFlag({
                ...enumFlag,
                flag: "--cloudflared-auto-start",
                given: options.cloudflaredAutoStart,
                values: BOOLEAN_WORDS,
            });
            if (autoStart === null) {
                return;
            }

            await runConfigSet({
                port: options.port,
                proxyKey: options.proxyKey,
                translate,
                thinking,
                publicHostname: options.publicHostname,
                publicBasePath: options.publicBasePath,
                exposureMode,
                publicBaseUrl: options.publicBaseUrl,
                tunnelName: options.tunnelName,
                cloudflaredConfigPath: options.cloudflaredConfig,
                cloudflaredAutoStart: autoStart === undefined ? undefined : autoStart === "true",
            });
        });
}
