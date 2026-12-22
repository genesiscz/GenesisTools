import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { Storage } from "@genesiscz/utils/storage/storage";
import { wisprflowSource } from "../../wisprflow/lib/meeting-source";
import { joinMeetings } from "./join-recordings";
import * as merge from "./merge";

describe("a join that is refused or fails", () => {
    const start = (sec: number) => new Date(Date.UTC(2026, 10, 2, 9, 0, sec)).toISOString();

    async function twoRecordings(name: string) {
        const store = new MeetingStore(new Storage(`meetings-${name}-${process.pid}`));
        const create = (meetingId: string, sec: number) =>
            store.create(
                { title: "Planning", start: start(sec), createdBy: "new", sources: { wisprflow: { meetingId } } },
                { command: "new", change: "test" }
            );
        const first = await create("first", 0);
        const second = await create("second", 600);
        const meeting = (id: string) => ({
            sourceId: "wisprflow",
            sourceMeetingId: id,
            title: "Planning",
            start: start(id === "first" ? 0 : 600),
            participants: [],
            speakers: [{ name: "Speaker 1" }],
            transcript: [{ speaker: "Speaker 1", startSec: 4, text: "A fixture line." }],
            folders: [],
        });
        const evidence = spyOn(wisprflowSource, "evidence").mockResolvedValue(null);
        const spies = [
            evidence,
            spyOn(wisprflowSource, "load").mockImplementation(async (id) => meeting(id)),
            spyOn(wisprflowSource, "recordingClock").mockImplementation(async (id) => ({
                startedAt: meeting(id).start,
            })),
            spyOn(wisprflowSource, "revision").mockResolvedValue(null),
            spyOn(wisprflowSource, "liveRecording").mockResolvedValue(null),
        ];
        const restore = () => {
            for (const spy of spies) {
                spy.mockRestore();
            }
        };

        return { store, ids: [first.id, second.id] satisfies [string, string], restore, evidence };
    }

    it("refuses a dry run on source sound that reaches into the second recording", async () => {
        const fx = await twoRecordings("join-dry-sound");
        const audioPath = join(mkdtempSync(join(tmpdir(), "join-dry-sound-")), "first.ogg");
        writeFileSync(audioPath, "sound");
        const heard = { audioPath, segments: [], speaking: [], files: [] };
        fx.evidence.mockImplementation(async (id) => (id === "first" ? heard : null));

        try {
            await expect(
                joinMeetings({
                    store: fx.store,
                    ids: fx.ids,
                    dryRun: true,
                    probe: async () => ({ durationSec: 900 }),
                })
            ).rejects.toThrow("two recordings of the same time");
        } finally {
            fx.restore();
        }
    });

    it("keeps both folders when the backup cannot be cloned back", async () => {
        const fx = await twoRecordings("join-restore");
        const cloneTree = merge.cloneTree;
        const clone = spyOn(merge, "cloneTree").mockImplementation((from, to) => {
            if (from.includes("/before/")) {
                throw new Error("no space left");
            }

            cloneTree(from, to);
        });
        const withRecords = fx.store.withRecords.bind(fx.store);
        const failing = spyOn(fx.store, "withRecords").mockImplementation(({ ids, fn }) =>
            withRecords({
                ids,
                fn: (current) =>
                    fn(current, async () => {
                        throw new Error("the disk is full");
                    }),
            })
        );

        try {
            await expect(
                joinMeetings({
                    store: fx.store,
                    ids: fx.ids,
                    backupRoot: mkdtempSync(join(tmpdir(), "join-restore-backup-")),
                })
            ).rejects.toThrow(/the disk is full.*could not be put back.*\/before\//);
            expect(fx.ids.map((id) => existsSync(fx.store.folder(id)))).toEqual([true, true]);
        } finally {
            failing.mockRestore();
            clone.mockRestore();
            fx.restore();
        }
    });
});
