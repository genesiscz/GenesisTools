#!/usr/bin/env bun

import { logger } from "@genesiscz/utils/logger";
import { callWorkHere } from "../doors/service";

// The `work-triggers` daemon task (`tools work triggers-install`): one triggers pass through the service door, so the
// notify pass runs after a firing, then exit. Each trigger carries its own next check, so most passes read nothing.

const log = logger.child({ component: "work/triggers-daemon" });

try {
    const reply = await callWorkHere("triggersRun", {}, { quiet: true });

    if (reply.ok) {
        log.info({ report: reply.data }, "work triggers run");
    } else {
        log.error({ diagnostics: reply.diagnostics }, "work triggers run refused");
        process.exitCode = 1;
    }
} catch (err) {
    log.error({ err }, "work triggers run failed");
    process.exitCode = 1;
}
