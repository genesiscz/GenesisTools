import { out } from "@genesiscz/utils/logger";
import { openMetricsService } from "@genesiscz/utils/metrics/service-client";
import { metricsDbPath } from "@genesiscz/utils/metrics/spool";
import { MetricsStore } from "@genesiscz/utils/metrics/store";
import type { MetricKeepChoice, MetricKeepEntry, MetricPruneResult } from "@genesiscz/utils/metrics/types";
import type { Command } from "commander";
import { printKeepRules, printPrune } from "../lib/display";
import { FlagError, parseTimeFlag } from "../lib/filters";
import { withFlags, withService } from "../lib/service";

/** A first pass over a large store takes minutes; the usual two minutes of a call would give up on it. */
const PRUNE_TIMEOUT_MS = 60 * 60_000;

interface PruneFlags {
    before?: string;
    dryRun?: boolean;
    compact?: boolean;
    json?: boolean;
}

function report(result: MetricPruneResult, flags: PruneFlags): void {
    if (flags.json) {
        out.result(result);
    } else {
        printPrune(result, { before: flags.before });
    }

    if (result.failed.length > 0) {
        process.exitCode = 1;
    }
}

/** A dry run changes nothing: it asks a running service, else reads the store file, and never starts or drains. */
async function dryRun(flags: PruneFlags, before: number | undefined): Promise<void> {
    const params = { dryRun: true, ...(before === undefined ? {} : { before }) };
    const opened = await openMetricsService({ start: false });

    if (opened.status === "connected") {
        try {
            report(await opened.client.call("prune", params, { timeoutMs: PRUNE_TIMEOUT_MS }), flags);
        } finally {
            opened.client.close();
        }

        return;
    }

    const store = MetricsStore.openReadOnly(metricsDbPath());

    if (!store) {
        out.printlnErr(`No metrics store yet (${metricsDbPath()}).`);
        return;
    }

    try {
        report(await store.prune(params), flags);
    } finally {
        store.close();
    }
}

async function prune(flags: PruneFlags): Promise<void> {
    const before = flags.before === undefined ? undefined : parseTimeFlag(flags.before, "--before");

    if (flags.dryRun) {
        if (flags.compact) {
            throw new FlagError("--compact changes the file, so it does not go with --dry-run");
        }

        await dryRun(flags, before);
        return;
    }

    await withService(async (client) => {
        const params = {
            ...(before === undefined ? {} : { before }),
            ...(flags.compact ? { compact: true } : {}),
        };
        report(await client.call("prune", params, { timeoutMs: PRUNE_TIMEOUT_MS }), flags);
    });
}

function choiceOf(text: string): MetricKeepChoice {
    if (text === "forever" || text === "default") {
        return text;
    }

    const days = /^(\d+)d$/.exec(text)?.[1];

    if (days === undefined || Number(days) < 1) {
        throw new FlagError(`keep ${text}: write a number of days (14d), forever or default`);
    }

    return Number(days);
}

async function readRules(): Promise<MetricKeepEntry[] | undefined> {
    const opened = await openMetricsService({ start: false });

    if (opened.status === "connected") {
        try {
            return await opened.client.call("keep.list", {});
        } finally {
            opened.client.close();
        }
    }

    const store = MetricsStore.openReadOnly(metricsDbPath());

    if (!store) {
        return undefined;
    }

    try {
        return store.keepRules();
    } finally {
        store.close();
    }
}

async function keep(args: string[], flags: { json?: boolean }): Promise<void> {
    if (args.length === 0) {
        const rules = await readRules();

        if (flags.json) {
            out.result(rules ?? []);
            return;
        }

        printKeepRules(rules ?? []);
        return;
    }

    const [project, metric, text] = args;

    if (!project || !metric || !text || args.length !== 3) {
        throw new FlagError("write: keep, or keep <project> <metric> <14d|forever|default>");
    }

    const choice = choiceOf(text);
    await withService(async (client) => {
        const entry = await client.call("keep.set", { project, metric, keep: choice });

        if (flags.json) {
            out.result(entry);
            return;
        }

        printKeepRules([entry]);
    });
}

export function registerKeepCommands(program: Command): void {
    program
        .command("prune")
        .description(
            "Apply the keep rules: move the old days of metrics with a rule into daily totals. --before also deletes older events of the others"
        )
        .option("--before <when>", "an age (90d, 12h) or an ISO time")
        .option("--dry-run", "print the days it would total and remove, and change nothing")
        .option("--compact", "afterwards rebuild the file when at least a fifth of it is free")
        .option("--json", "print the answer as JSON")
        .action((flags: PruneFlags) => withFlags(() => prune(flags)));

    program
        .command("keep [args...]")
        .description("The keep rules and who set them; keep <project> <metric> <14d|forever|default> sets your own")
        .option("--json", "print the answer as JSON")
        .action((args: string[], flags: { json?: boolean }) => withFlags(() => keep(args, flags)));
}
