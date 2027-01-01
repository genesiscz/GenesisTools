import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { Command } from "commander";

/**
 * One entry per `tools ai` subcommand tree. Registering all seven eagerly cost
 * every invocation the whole set, and the heaviest three (`usage` 186 ms,
 * `config` 184 ms, `accounts` 155 ms cold) are the ones `tools ai sessions`
 * never needs.
 *
 * The commands declared inline in `index.ts` (translate, summarize, image,
 * classify, models) stay eager: they are closures over this file's own
 * functions, and every module those functions need is imported at its use site.
 *
 * `registrars.test.ts` asserts that every `names` entry is what the registrar
 * really registers, so a renamed command cannot silently stop matching.
 */
export const AI_REGISTRARS: LazyRegistrar[] = [
    { names: ["accounts"], load: async () => (await import("./commands/accounts")).registerAccountsCommands },
    {
        names: ["codex"],
        load: async () => (await import("./commands/accounts/login")).registerAiProviderLoginCommands,
    },
    { names: ["cmux"], load: async () => (await import("./commands/cmux")).registerCmuxCommands },
    { names: ["config"], load: async () => (await import("./commands/config")).registerConfigCommands },
    { names: ["consent"], load: async () => (await import("./commands/consent")).registerConsentCommands },
    { names: ["gate"], load: async () => (await import("./commands/gate")).registerGateCommands },
    { names: ["gpu"], load: async () => (await import("./commands/gpu")).registerGpuCommands },
    { names: ["media"], load: async () => (await import("./commands/media")).registerMediaCommands },
    {
        names: ["session-host"],
        load: async () => (await import("./commands/session-host")).registerSessionHostCommands,
    },
    { names: ["sessions"], load: async () => (await import("./commands/sessions")).registerSessionsCommands },
    { names: ["statusline"], load: async () => (await import("./commands/statusline")).registerStatuslineCommands },
    { names: ["tokens"], load: async () => (await import("./commands/tokens")).registerTokensCommands },
    { names: ["voices"], load: async () => (await import("./commands/voices")).registerAiVoicesCommands },
    {
        // `tools ai usage` opens the dashboard across every provider that reports quota; its
        // `daemon` subcommands own the one `ai-usage-poll` task (spec sections 6.5 and 7.5).
        names: ["usage"],
        load: async () => {
            const [
                { registerAiUsageCommand },
                { registerAiUsageLimitsCommand },
                { registerAiUsageSessionsCommand },
                { registerUsageDaemonCommands },
                { registerAiUsageEventsCommand },
                { registerAiUsageCallsCommand },
                { registerAiUsageAlertsCommand },
                { registerAiUsageAttributionCommands, registerAiUsageDriftCommand },
                { registerAiUsageBudgetsCommands },
                { registerAiUsageDigestCommand },
                registerSpendAlias,
            ] = await Promise.all([
                import("./commands/usage/index"),
                import("./commands/usage/limits"),
                import("./commands/usage/sessions"),
                import("./commands/usage/daemon"),
                import("./commands/usage/events"),
                import("./commands/usage/calls"),
                import("./commands/usage/alerts"),
                import("./commands/usage/attribution"),
                import("./commands/usage/budgets"),
                import("./commands/usage/digest"),
                import("./commands/usage/spend").then(({ loadUsageSpendAlias }) => loadUsageSpendAlias(process.argv)),
            ]);

            return (program: Command) => {
                const usageCmd = program.command("usage").description("Usage limits for every AI provider");
                registerAiUsageCommand(usageCmd);
                const limitsCmd = registerAiUsageLimitsCommand(usageCmd);
                registerAiUsageAttributionCommands(limitsCmd);
                registerAiUsageDriftCommand(limitsCmd);
                registerAiUsageSessionsCommand(usageCmd);
                registerUsageDaemonCommands(usageCmd);
                registerAiUsageEventsCommand(usageCmd);
                registerAiUsageCallsCommand(usageCmd);
                registerAiUsageAlertsCommand(usageCmd);
                registerAiUsageBudgetsCommands(usageCmd);
                registerAiUsageDigestCommand(usageCmd);
                registerSpendAlias(usageCmd);
            };
        },
    },
    { names: ["video"], load: async () => (await import("./commands/video")).registerVideoCommand },
    {
        names: ["warmup"],
        load: async () => {
            const register = (await import("./commands/warmup")).registerWarmupCommand;

            return (program: Command) => register(program, { tool: `${toolCommand("ai warmup")}` });
        },
    },
];
