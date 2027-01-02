#!/usr/bin/env bun
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * The measurement with the real model, in one go: two videos from their questions, the judge over both, a picture of
 * every shot, and the judge over the set of pairs. It asks only the Claude subscription. What is done is kept, so a run
 * that stops goes on. Run it with a GENESIS_TOOLS_HOME of its own:
 *
 *   bun src/clips/lib/studio/writer/live-proof.ts <folder for the report> [--ask-vault]
 */
import { startedHere } from "@genesiscz/utils/ai/consent/started-here";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { openDoor } from "../door";
import { stillOfShot } from "../stills";
import { listVideos, newVideo, readVideo } from "../store";
import judgeSet from "./__fixtures__/judge-set.json";
import { type Call, NeedsVaultYes, totalOf } from "./door";
import { type Judged, judgeSentence } from "./judge";
import { judgeStudioVideo, LIVE_WRITER, type WriterDeps, writeVideo } from "./run";
import { readWriterState } from "./state";
import type { WriteAnswer } from "./write";

const VIDEOS = [
    { id: "sea", language: "cs", question: "Why does the sea taste salty but rain does not?" },
    { id: "sky", language: "en", question: "Why is the sky blue?" },
];

async function video(
    { id, language, question }: (typeof VIDEOS)[number],
    folder: string,
    askVault: boolean,
    deps: WriterDeps
) {
    if (!listVideos().some((item) => item.id === id)) {
        await newVideo({ series: "science", question, id, language });
    }

    let written: WriteAnswer | null = null;

    if (!readWriterState(id)?.scriptDone) {
        written = await writeVideo({ videoId: id, askVault, onStep: (message) => out.println(`  ${message}`) }, deps);
        atomicWriteFileSync(join(folder, `${id}-write.json`), SafeJSON.stringify(written, null, 2));
    }

    const judged = await judgeStudioVideo({ videoId: id, askVault }, deps);
    atomicWriteFileSync(join(folder, `${id}-judge.json`), SafeJSON.stringify(judged, null, 2));
    const door = await openDoor();

    for (const scene of readVideo(id).scenes) {
        for (const shot of scene.shots) {
            const { path } = await stillOfShot({ videoId: id, scene: scene.id, shot: shot.id, door });
            copyFileSync(path, join(folder, `${id}-${scene.id}${shot.id}.jpg`));
        }
    }

    atomicWriteFileSync(join(folder, `${id}.video.json`), SafeJSON.stringify(readVideo(id), null, 2));
    return { id, written: totalOf(readWriterState(id)?.calls ?? []), judged: judged.used };
}

interface PairResult extends Judged {
    id: string;
    holds: boolean;
    expected: boolean;
    call: Call;
}

async function pairs(folder: string, askVault: boolean, deps: WriterDeps) {
    const door = await deps.openModel(null, {
        askAgain: askVault,
        purpose: "It measures the writer and the judge on made-up pairs.",
        sends: {
            // Nothing is counted: the pairs do not exist yet.
            sources: [{ count: 0, one: "made-up check", many: "made-up checks" }],
            text: { later: "The pairs are made up while it runs." },
        },
        startedBy: startedHere(),
    });
    const resultsPath = join(folder, "judge-set-results.json");
    // The pairs of a run that stopped are not asked again. Another folder measures anew.
    const results: PairResult[] = existsSync(resultsPath)
        ? SafeJSON.parse(readFileSync(resultsPath, "utf8"), { strict: true })
        : [];

    try {
        for (const { id, language, sentence, passage, holds, expect } of judgeSet) {
            if (results.some((result) => result.id === id)) {
                continue;
            }

            const { judged, call } = await judgeSentence(
                door,
                { say: sentence, sayAs: null, drawn: [], passages: [passage] },
                language
            );
            results.push({ ...judged, id, holds, expected: expect.includes(judged.grade), call });
            atomicWriteFileSync(resultsPath, SafeJSON.stringify(results, null, 2));
            out.println(`  ${id}  ${judged.grade}`);
        }
    } finally {
        await door.close?.();
    }
    return {
        pairs: results.length,
        wrongSaysIt: results.filter(({ holds, grade }) => !holds && grade === "says-it").map(({ id }) => id),
        trueDoubted: results.filter(({ holds, grade }) => holds && grade !== "says-it").map(({ id }) => id),
        otherThanExpected: results.filter(({ expected }) => !expected).map(({ id, grade }) => `${id}: ${grade}`),
        used: { ...totalOf(results.map(({ call }) => call)), model: door.model, account: door.account },
    };
}

export async function liveProof(folder: string, askVault: boolean, deps: WriterDeps = LIVE_WRITER) {
    mkdirSync(folder, { recursive: true });
    out.println("Judge set");
    const set = await pairs(folder, askVault, deps);
    const videos = [];

    for (const wanted of VIDEOS) {
        out.println(wanted.question);
        videos.push(await video(wanted, folder, askVault, deps));
    }

    const report = { set, videos };
    atomicWriteFileSync(join(folder, "live-proof.json"), SafeJSON.stringify(report, null, 2));
    return report;
}

if (import.meta.main) {
    const [folder, flag] = process.argv.slice(2);

    if (!folder) {
        out.println("Give the folder for the report: bun src/clips/lib/studio/writer/live-proof.ts <folder>");
        process.exit(1);
    }

    try {
        out.println(SafeJSON.stringify(await liveProof(folder, flag === "--ask-vault"), null, 2));
    } catch (error) {
        if (error instanceof NeedsVaultYes) {
            out.println(error.message);
            process.exit(2);
        }

        throw error;
    }
}
