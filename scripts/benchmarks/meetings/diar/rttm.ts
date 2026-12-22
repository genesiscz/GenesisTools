import type { SpeakerTurn } from "./types";

/** Reads NIST RTTM text. Only SPEAKER rows count. The result is keyed by the file id of column two. */
export function parseRttm(text: string): Map<string, SpeakerTurn[]> {
    const files = new Map<string, SpeakerTurn[]>();
    for (const [index, raw] of text.split("\n").entries()) {
        const line = raw.trim();
        if (!line || line.startsWith(";") || line.startsWith("#")) {
            continue;
        }

        const cells = line.split(/\s+/);
        if (cells[0] !== "SPEAKER") {
            continue;
        }

        const start = Number(cells[3]);
        const duration = Number(cells[4]);
        const speaker = cells[7];
        if (
            !cells[1] ||
            !speaker ||
            !Number.isFinite(start) ||
            !Number.isFinite(duration) ||
            start < 0 ||
            duration < 0
        ) {
            throw new Error(`Invalid RTTM row ${index + 1}: ${line}`);
        }

        if (duration === 0) {
            continue;
        }

        const turns = files.get(cells[1]) ?? [];
        turns.push({ start, end: start + duration, speaker });
        files.set(cells[1], turns);
    }

    for (const turns of files.values()) {
        turns.sort((a, b) => a.start - b.start || a.end - b.end);
    }

    return files;
}

export function formatRttm(file: string, turns: readonly SpeakerTurn[]): string {
    if (/\s/.test(file)) {
        throw new Error(`An RTTM file id holds no white space: ${file}`);
    }

    return [...turns]
        .sort((a, b) => a.start - b.start || a.end - b.end)
        .map(
            ({ start, end, speaker }) =>
                `SPEAKER ${file} 1 ${start.toFixed(3)} ${(end - start).toFixed(3)} <NA> <NA> ${speaker.replace(/\s+/g, "_")} <NA> <NA>`
        )
        .join("\n")
        .concat(turns.length ? "\n" : "");
}
