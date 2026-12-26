import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import { requestAfterProject, requestAfterRecording } from "./request";
import { EngineJobStore } from "./store";

const scratch = () => mkdtempSync(join(tmpdir(), "engine-jobs-request-"));

test("a recording adds a job by itself, and none once somebody turns the run off", async () => {
    const store = new MeetingStore(new Storage(`engine-request-${process.pid}`));
    const config = new MeetingsConfigStore(new Storage(`engine-request-config-${process.pid}`));
    const jobs = new EngineJobStore({ dir: scratch() });
    let launched = 0;
    const launch = async () => {
        launched++;
        return { status: "failed" as const, reason: "fixture" };
    };
    const { id } = await store.create(
        { title: "Planning", start: "2026-11-05T10:00:00.000Z", createdBy: "new" },
        { command: "new", change: "fixture" }
    );
    await config.update((raw) => {
        raw.global = { engine: { afterRecording: "off" } };
    });
    expect(await requestAfterRecording(store, id, { jobs, config, launch })).toBeUndefined();
    expect([jobs.list(), launched]).toEqual([[], 0]);

    await config.update((raw) => {
        raw.global = {};
    });
    expect(await requestAfterRecording(store, id, { jobs, config, launch })).toMatchObject({ state: "waiting" });
    expect(launched).toBe(1);
});

test("a jobs folder that does not read never fails the project that was just saved", async () => {
    const store = new MeetingStore(new Storage(`engine-request-unread-${process.pid}`));
    // A file where the folder should be: every read of the folder throws.
    const dir = join(scratch(), "jobs");
    writeFileSync(dir, "");
    const jobs = new EngineJobStore({ dir });
    expect(() => jobs.list()).toThrow();
    expect(await requestAfterProject(store, "planning", { jobs })).toBeUndefined();
});

test("a request whose running job dies under it joins its second run, and gets a new job after that", async () => {
    let alive = true;
    let reads = 0;
    const jobs = new EngineJobStore({
        dir: scratch(),
        // The process ends after the queue said that its job runs, and before the request joins that job.
        alive: () => alive || reads++ === 0,
    });
    const first = await jobs.request({ meeting: "planning", trigger: "person" });
    await jobs.change(first.job.id, { set: { state: "running" } });
    expect(await jobs.request({ meeting: "planning", trigger: "agent" })).toMatchObject({
        job: { id: first.job.id },
        joined: true,
    });

    alive = false;
    expect(await jobs.request({ meeting: "planning", trigger: "agent" })).toMatchObject({
        job: { id: first.job.id, state: "waiting" },
        joined: true,
    });

    alive = true;
    await jobs.change(first.job.id, { set: { state: "running" } });
    alive = false;
    const next = await jobs.request({ meeting: "planning", trigger: "agent" });
    expect(next).toMatchObject({ job: { state: "waiting" }, joined: false });
    expect(next.job.id).not.toBe(first.job.id);
    expect(jobs.read(first.job.id)?.state).toBe("failed");
});
