/**
 * AMI single distant microphone (`Array1-01`, channel 1) with the `only_words` references and the UEM files of
 * github.com/pyannote/AMI-diarization-setup. This is the setup behind the published pyannote AMI SDM numbers.
 * Licence CC BY 4.0. The test split is all 16 meetings; the development split is only its first 6 meetings, the
 * tuning set of this benchmark.
 */
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    renameSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { out } from "@genesiscz/utils/logger";
import { benchPath, freeBytes } from "./corpus";
import { parseRttm } from "./rttm";
import type { Corpus, CorpusItem, CorpusSplit, Span } from "./types";

const ID = "ami-sdm";
const MIRROR = "https://groups.inf.ed.ac.uk/ami/AMICorpusMirror/amicorpus";
const SETUP = "https://raw.githubusercontent.com/pyannote/AMI-diarization-setup/main";
/** The development meetings this benchmark tunes on. */
const DEV_MEETINGS = 6;
/** One Array1-01 file is at most about 85 MB; refuse a download that could cross the floor. */
const LARGEST_FILE = 100 * 1024 * 1024;
const CURL_TIMEOUT_MS = 15 * 60 * 1000;

const path = {
    list: (split: CorpusSplit) => benchPath("corpora", ID, "lists", `${split}.meetings.txt`),
    audio: (item: string) => benchPath("corpora", ID, "audio", `${item}.wav`),
    reference: (split: CorpusSplit, item: string) => benchPath("corpora", ID, "reference", split, `${item}.rttm`),
    uem: (item: string) => benchPath("corpora", ID, "uem", `${item}.uem`),
};

async function fetchText(url: string): Promise<string> {
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) {
        throw new Error(`GET ${url}: HTTP ${response.status}`);
    }

    return response.text();
}

async function keep(file: string, url: string): Promise<number> {
    if (existsSync(file)) {
        return 0;
    }

    const text = await fetchText(url);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return text.length;
}

async function meetings(split: CorpusSplit): Promise<string[]> {
    await keep(path.list(split), `${SETUP}/lists/${split}.meetings.txt`);
    const all = readFileSync(path.list(split), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
    return split === "dev" ? all.slice(0, DEV_MEETINGS) : all;
}

/** Resumable download into `<file>.part`, renamed when curl ends well. */
async function download(url: string, file: string, signal?: AbortSignal): Promise<number> {
    const part = `${file}.part`;
    mkdirSync(dirname(file), { recursive: true });
    const proc = Bun.spawn(["curl", "-fsSL", "--retry", "3", "-C", "-", "-o", part, url], {
        stdout: "ignore",
        stderr: "pipe",
        signal: signal ?? AbortSignal.timeout(CURL_TIMEOUT_MS),
    });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (code !== 0) {
        throw new Error(`curl ${url} exited ${code}: ${stderr.trim()}`);
    }

    renameSync(part, file);
    return statSync(file).size;
}

/** A WAV whose length matches its RIFF header. Another process may still be writing a shorter one. */
function whole(file: string): boolean {
    const head = Buffer.alloc(8);
    const fd = openSync(file, "r");
    try {
        readSync(fd, head, 0, 8, 0);
    } finally {
        closeSync(fd);
    }

    return head.toString("ascii", 0, 4) === "RIFF" && statSync(file).size >= head.readUInt32LE(4) + 8;
}

function parseUem(text: string): Span[] {
    return text
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter((cells) => cells.length >= 4)
        .map((cells) => ({ start: Number(cells[2]), end: Number(cells[3]) }));
}

export const amiSdm: Corpus = {
    id: ID,
    licence: "CC BY 4.0",
    source: `${MIRROR} (Array1-01) + ${SETUP} (only_words, uems)`,

    async prepare({ split, limit, minFreeBytes, signal }) {
        const ids = (await meetings(split)).slice(0, limit);
        let addedBytes = 0;
        const failed: string[] = [];
        for (const id of ids) {
            addedBytes += await keep(path.reference(split, id), `${SETUP}/only_words/rttms/${split}/${id}.rttm`);
            addedBytes += await keep(path.uem(id), `${SETUP}/uems/${split}/${id}.uem`);
            if (existsSync(path.audio(id))) {
                if (!whole(path.audio(id))) {
                    out.log.warn(`${id}: the file is shorter than its header says; another download may be running`);
                }

                continue;
            }

            const free = freeBytes();
            if (free - LARGEST_FILE < minFreeBytes) {
                throw new Error(
                    `Refusing to download ${id}: ${(free / 2 ** 30).toFixed(1)} GB free, the floor is ${(minFreeBytes / 2 ** 30).toFixed(1)} GB`
                );
            }

            try {
                const size = await download(`${MIRROR}/${id}/audio/${id}.Array1-01.wav`, path.audio(id), signal);
                addedBytes += size;
                out.log.info(`${id}: ${(size / 2 ** 20).toFixed(1)} MiB`);
            } catch (error) {
                failed.push(id);
                out.log.warn(`${id}: ${error instanceof Error ? error.message : String(error)}`);
            }

            // The mirror answers quick request loops with empty replies.
            await Bun.sleep(2000);
        }

        if (failed.length) {
            throw new Error(`Not downloaded: ${failed.join(", ")}. Run prepare again; present files are kept.`);
        }

        return { addedBytes, items: ids.length };
    },

    async items(split) {
        const items: CorpusItem[] = [];
        for (const id of await meetings(split)) {
            if (!existsSync(path.audio(id)) || !existsSync(path.reference(split, id))) {
                continue;
            }

            if (!whole(path.audio(id))) {
                out.log.warn(`${id}: skipped, the audio file is incomplete`);
                continue;
            }

            const reference = parseRttm(readFileSync(path.reference(split, id), "utf8")).get(id) ?? [];
            const scored = existsSync(path.uem(id)) ? parseUem(readFileSync(path.uem(id), "utf8")) : undefined;
            items.push({
                id,
                audio: path.audio(id),
                reference,
                scored,
                speakers: new Set(reference.map((turn) => turn.speaker)).size,
                split,
            });
        }

        return items;
    },
};
