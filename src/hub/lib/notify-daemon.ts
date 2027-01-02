#!/usr/bin/env bun

import { logger } from "@genesiscz/utils/logger";
import { notDueYet } from "./notify-due";

// The `hub-pr-notify` daemon task (`tools hub notify install`): one tick a minute, one poll, then exit. The poll
// fetches only the repos whose own cadence has come, so most ticks end after reading two small JSON files. Those load
// neither the poll nor the rules: loading them was most of the 330 ms of CPU of each of the 1,410 ticks of a day.

const skipped = notDueYet();

if (skipped) {
    logger
        .child({ component: "hub/notify-daemon" })
        .info({ skipped, items: 0, posted: 0, requests: 0 }, "notify daemon run");
} else {
    const { runNotifyTick } = await import("./notify-tick");
    await runNotifyTick();
}
