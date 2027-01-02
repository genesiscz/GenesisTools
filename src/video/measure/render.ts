import { basename } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatDateTime } from "@genesiscz/utils/date";
import { formatDuration } from "@genesiscz/utils/format";
import { formatTable } from "@genesiscz/utils/table";
import { clock } from "@genesiscz/utils/video/look";
import type { ClueState } from "@genesiscz/utils/video/measure/clues";
import { sayTime } from "@genesiscz/utils/video/measure/say";
import { z } from "zod";
import {
    MEASURE_METHODS,
    measureClues,
    measureConclude,
    measureExchanges,
    measureFair,
    measureFilm,
    measureForget,
    measureJudge,
    measureList,
    measureLook,
    measureMark,
    measureMeter,
    measurePreflight,
    measureReport,
    measureRun,
    measureSense,
    measureShow,
    measureTruth,
} from "./api";
import type { Blank } from "./judge/blank";
import { readoutCommand } from "./name";

const table = (headers: string[], rows: string[][]) => formatTable(rows, headers, { maxColWidth: 120 });

function preflightText(result: z.output<typeof measurePreflight.result>): string {
    const { movie, range, faces, can, sensors, askFirst } = result;
    const sound = movie.sound
        ? `${movie.sound.codec}${movie.sound.kbps === null ? "" : ` ${movie.sound.kbps} kbit/s`}`
        : "no sound";
    const lines = [
        movie.path,
        `${movie.width}x${movie.height}, ${clock(movie.durationSec)}, ${Number(movie.fps.toFixed(2))} fps${movie.evenSteps ? "" : " (uneven steps)"}, ${sound}`,
        `Part: ${clock(range.fromSec)} to ${clock(range.toSec)}`,
        "notLooked" in faces ? `Faces: not looked for, ${faces.notLooked}` : `Faces: ${faces.found}`,
        "",
        can.length > 0
            ? table(
                  ["CAN", "DETECTOR", "WHY"],
                  can.map((entry) => [entry.answer, entry.title, entry.because])
              )
            : "No detector is built yet.",
    ];

    if (sensors.length > 0) {
        lines.push(
            "",
            table(
                ["SENSOR", "TIME ON THIS MAC", "STATE"],
                sensors.map((sensor) => [
                    sensor.id,
                    `${formatDuration(sensor.seconds, "s")} (${sensor.measuredHere ? "measured here" : "a guess"})`,
                    sensor.saved ? "saved already" : sensor.ready ? "ready" : (sensor.because ?? "not ready"),
                ])
            )
        );
    }

    if (askFirst.length > 0) {
        lines.push("", "Needs you first:", ...askFirst.map(({ says, command }) => `- ${says} ${command}`));
    }

    return lines.join("\n");
}

function passLines(passes: z.output<typeof measureSense.result>["passes"]): string[] {
    return passes.map(({ sensor, answer, because, command }) =>
        [`${sensor}: ${answer}`, because, command && `run: ${command}`].filter(Boolean).join(", ")
    );
}

function readingsText(result: Pick<z.output<typeof measureShow.result>, "readings" | "ran">): string {
    const lines: string[] = [];

    if (result.readings.length > 0) {
        lines.push(
            table(
                ["AT", "WHAT", "VALUE", "ERROR", "AGAINST THE USUAL", "STANDS OUT", "QUALITY", "ID"],
                result.readings.map((row) => [
                    row.at,
                    row.title,
                    row.value,
                    row.error,
                    row.against ?? "",
                    row.against === null ? "" : row.standsOut ? "yes" : "no",
                    row.quality,
                    row.id,
                ])
            )
        );

        for (const row of result.readings) {
            lines.push(
                `${row.id}: read from ${row.basis}.${row.chance === null ? "" : ` ${row.chance}`}`,
                ...row.assumes.map((one) => `  Assumes: ${one}`)
            );
        }

        // Ten pitches have one rule, which is a long text.
        const rules = new Set(result.readings.map(({ title, rule }) => `Rule of ${title}: ${rule}.`));
        lines.push("", ...rules, "");
    } else {
        lines.push("No reading.");
    }

    for (const { detector, of, answer, because } of result.ran) {
        if (answer !== "readings") {
            lines.push(
                `${detector} on ${of}: ${answer === "nothing" ? "looked and found nothing" : `not looked for, ${because}`}`
            );
        }
    }

    return lines.join("\n");
}

const writtenBy = (by: { kind: "person" } | { kind: "model"; model: string }) =>
    by.kind === "model" ? by.model : "a person";

function markLine(mark: z.output<typeof measureShow.result>["marks"][number]): string {
    const passages = mark.passages.map((one) => `${sayTime(one.fromSec)} "${one.quote}"`).join(" and ");
    const agreed = mark.agreed === null ? "" : mark.agreed ? ", a person agrees" : ", a person does not agree";
    const source = mark.source ? `, record: ${mark.source}` : "";
    return `${mark.id}: ${passages}, by ${writtenBy(mark.by)}${agreed}${source}`;
}

function blankLines(place: string, { description, proofs, against, confidence, settles }: Blank): string[] {
    if (description === null) {
        return [];
    }

    const sure = confidence === null ? "" : ` (${Math.round(100 * confidence)}% sure that it follows)`;
    return [
        `${place}${sure}: ${description}`,
        ...proofs.map(({ id, why }) => `  Proof ${id}: ${why}`),
        ...against.map(({ id, why }) => `  Against${id === null ? "" : ` ${id}`}: ${why}`),
        ...(settles === null ? [] : [`  What would settle it: ${settles}`]),
    ];
}

const refusedLines = (refused: ReadonlyArray<{ place: string; because: readonly string[] }>): string[] =>
    refused.map(({ place, because }) => `Not taken, ${place}: ${because.join("; ")}`);

function judgementLines(saved: z.output<typeof measureShow.result>["judgement"]): string[] {
    if (!saved) {
        return [];
    }

    const { whole, moments, clues } = saved.filled;
    const lines = [
        ...blankLines("The whole part", whole),
        ...moments.flatMap(({ id, judge }) => blankLines(id, judge)),
        ...clues.flatMap(({ id, judge }) => blankLines(id, judge)),
    ];
    return [
        `Judged by ${writtenBy(saved.by)}${lines.length === 0 ? ": nothing was taken" : ""}`,
        ...lines,
        ...refusedLines(saved.refused),
    ];
}

function exchangesText({ id, exchanges }: z.output<typeof measureExchanges.result>): string {
    if (exchanges.length === 0) {
        return `${id}: no question could be paired with its answer for sure.`;
    }

    return [
        id,
        ...exchanges.flatMap((exchange) => [
            exchange.id,
            `  ${sayTime(exchange.question.fromSec)} ${exchange.question.speaker} asks: ${exchange.question.text}`,
            `  ${sayTime(exchange.answer.fromSec)} ${exchange.answer.speaker} answers: ${exchange.answer.text}`,
            ...exchange.marks.map((mark) => `  mark ${markLine(mark)}`),
        ]),
    ].join("\n");
}

function fairText({ speakers }: z.output<typeof measureFair.result>): string {
    return speakers
        .flatMap(({ of, fair, checks }) => [
            `Speaker ${of}, a fair comparison: ${fair.answer} (${fair.because})`,
            table(
                ["ANSWER", "QUESTION", "WHY", "WHO", "ID"],
                checks.map((check) => [
                    check.answer,
                    check.asks,
                    check.because,
                    check.writer ? writtenBy(check.writer) : check.by === "code" ? "code" : "",
                    check.id,
                ])
            ),
        ])
        .join("\n");
}

function lookText(result: z.output<typeof measureLook.result>): string {
    return [
        `${result.id}, looked at by ${result.model}`,
        ...result.watch.map(({ label, why }) => `Look closely at ${label}: ${why}`),
        ...result.marks.map((mark) => `mark ${markLine(mark)}`),
        ...result.fairness.map(
            ({ speaker, id, answer, because }) => `Speaker ${speaker}, ${id}: ${answer}, ${because}`
        ),
        ...(result.dropped.length > 0
            ? [`Dropped: ${result.dropped.length}`, ...result.dropped.map((one) => `- ${one}`)]
            : []),
    ].join("\n");
}

function showText(result: z.output<typeof measureShow.result>): string {
    const { analysis, movieChanged, notes } = result;
    return [
        `${result.id}: ${analysis.movie.path}`,
        ...(movieChanged ? ["The video changed since this analysis was made. Run it again."] : []),
        readingsText(result),
        ...notes.map((note) => {
            const gone = note.readingGone ? " (its reading is gone)" : "";
            return `Possible meaning of ${note.reading}${gone}, by ${writtenBy(note.by)}: ${note.text}`;
        }),
        ...result.watch.map(({ label, why, by }) => `Look closely at ${label}, by ${writtenBy(by)}: ${why}`),
        ...(result.marks.length > 0 ? ["", "Marks on words (no measurements):", ...result.marks.map(markLine)] : []),
        ...(result.fairness.length > 0
            ? [
                  "",
                  "Answers about a fair comparison:",
                  ...result.fairness.map(
                      (one) => `${one.of} ${one.question}: ${one.answer}, ${one.because}, by ${writtenBy(one.by)}`
                  ),
              ]
            : []),
        ...(result.judgement ? ["", ...judgementLines(result.judgement)] : []),
    ].join("\n");
}

const SAID_STATE: Record<ClueState, string> = {
    read: "read",
    nothing: "looked for, not found",
    missing: "could not be read",
    reader: "marked on the words",
    card: "not read",
};

function cluesText({ analysis, clues }: z.output<typeof measureClues.result>): string {
    if (clues.length > 1) {
        return table(
            ["ID", "CLUE", ...(analysis === null ? [] : ["STATE", "VALUES", "STAND OUT"]), "EVIDENCE"],
            clues.map((clue) => [
                clue.id,
                clue.title,
                ...(analysis === null ? [] : [SAID_STATE[clue.state], String(clue.rows.length), String(clue.standOut)]),
                clue.evidence,
            ])
        );
    }

    return clues
        .flatMap((clue) => [
            `${clue.title} (${clue.id})`,
            `Shows: ${clue.shows}`,
            `Does not show: ${clue.showsNot}`,
            `Evidence: ${clue.evidence}`,
            ...(clue.belief ? [`People say: ${clue.belief.says}`, `In fact: ${clue.belief.truth}`] : []),
            ...(clue.usualCauses.length > 0 ? [`Everyday causes: ${clue.usualCauses.join("; ")}`] : []),
            ...(clue.needs.length > 0 ? [`Needed before two moments are compared: ${clue.needs.join("; ")}`] : []),
            ...clue.rules.flatMap(({ title, say, proof }) => [`Rule of ${title}: ${say}`, ...proof]),
            ...(analysis !== null && clue.because !== null ? [`In this video: ${clue.because}`] : []),
            ...clue.rows.map((row) => `${row.at} ${row.value} (${row.error})${row.against ? `, ${row.against}` : ""}`),
            ...clue.sources.flatMap(({ authors, year, title, url, read, quotes }) => [
                `- ${authors} (${year}). ${title}. ${url} (${read === "part" ? "read in part" : `read: ${read}`})`,
                ...quotes.map(({ where, quote }) => `  "${quote}" (${where})`),
            ]),
        ])
        .join("\n");
}

/** Zero to a hundred in so many signs; 50 stands in the middle. */
const SCALE_SIGNS = 41;

function scaleText({ value, low, high }: { value: number | null; low: number | null; high: number | null }): string {
    const place = (one: number) => Math.round((one / 100) * (SCALE_SIGNS - 1));
    const signs = Array.from({ length: SCALE_SIGNS }, (_, i) => {
        if (value !== null && i === place(value)) {
            return "●";
        }

        if (low !== null && high !== null && i >= place(low) && i <= place(high)) {
            return "═";
        }

        return i === place(50) ? "┼" : "·";
    });
    return `[${signs.join("")}]`;
}

function meterText({ id, moments }: z.output<typeof measureMeter.result>): string {
    if (moments.length === 0) {
        return `${id}: nobody said who speaks, so there is no moment to judge: ${readoutCommand("who")} ${id} --speakers <n>`;
    }

    const open = new Map<string, { asks: string; because: string; moments: number }>();

    for (const one of moments.flatMap((moment) => moment.open)) {
        open.set(one.id, { asks: one.asks, because: one.because, moments: (open.get(one.id)?.moments ?? 0) + 1 });
    }

    return [
        id,
        ...moments.flatMap(({ id: moment, fromSec, toSec, question, said, meter, truth }) => [
            "",
            `${moment}, ${sayTime(fromSec)} to ${sayTime(toSec)}${truth === null ? "" : `, known as ${truth === "lie" ? "a lie" : "true"}`}`,
            ...(question === null ? [] : [`  asked: ${question}`]),
            ...(said === null ? [] : [`  said: ${said}`]),
            `  ${scaleText(meter)} ${meter.title}`,
            ...meter.lines.map((line) => `  ${line}`),
            ...meter.shares
                .filter(({ counts }) => counts)
                .map((share) => `  - ${share.title}: ${share.says}, ${share.because}`),
            ...meter.shares
                .filter(({ counts }) => !counts)
                .map((share) => `  - ${share.title} counts for nothing: ${share.because}`),
        ]),
        ...(open.size > 0 ? ["", "Questions about a fair comparison that only a person or a model can answer:"] : []),
        ...[...open].map(
            ([question, one]) =>
                `? ${question}: ${one.asks} (${one.because}; ${one.moments} of ${moments.length} moments)`
        ),
        "",
        moments[0].meter.means,
        moments[0].meter.tested,
    ].join("\n");
}

function truthText({ moments, people, hitRate, needs }: z.output<typeof measureTruth.result>): string {
    if (!hitRate) {
        return `${moments} moments with a known truth are saved. A hit rate needs ${needs.lies} lies and ${needs.truths} truths of ${needs.people} people.`;
    }

    const percent = (share: number) => `${Math.round(100 * share)}%`;
    return `The meter was right in ${percent(hitRate.value)} of ${moments} moments of ${people} people whose truth is known (${percent(hitRate.low)} to ${percent(hitRate.high)}).`;
}

const TEXT: Record<string, (result: unknown) => string> = {
    [measureExchanges.name]: (result) => exchangesText(measureExchanges.result.parse(result)),
    [measureFair.name]: (result) => fairText(measureFair.result.parse(result)),
    [measureLook.name]: (result) => lookText(measureLook.result.parse(result)),
    [measureConclude.name]: (result) => {
        const { id, judgement } = measureConclude.result.parse(result);
        return [id, ...judgementLines(judgement)].join("\n");
    },
    [measureMark.name]: (result) => {
        const { id, marks } = measureMark.result.parse(result);
        return [`Saved in ${id}`, ...marks.map(markLine)].join("\n");
    },
    [measureJudge.name]: (result) => {
        const { path, moments, clues, left } = measureJudge.result.parse(result);
        return [
            path,
            `${moments} moments and ${clues} clues, each with empty fields under "judge". The file says how to fill them in.`,
            ...(left === null ? [] : [left]),
            `Then: ${readoutCommand("report", path)}`,
        ].join("\n");
    },
    [measureFilm.name]: (result) => {
        const { edit, kept } = measureFilm.result.parse(result);
        return [
            edit,
            ...(kept ? [`There was a film already, perhaps with changes of yours. It is kept: ${kept}`] : []),
            `Look at it and change it: ${toolCommand("recorder edit", edit)}`,
            `Make a movie of it: ${toolCommand("recorder export", edit)}`,
        ].join("\n");
    },
    [measureForget.name]: (result) => {
        const { id, restore, until } = measureForget.result.parse(result);
        return [
            `${id} is removed. The video stays.`,
            ...(restore && until ? [`To get it back before ${formatDateTime(until)}: ${restore}`] : []),
        ].join("\n");
    },
    [measureReport.name]: (result) => {
        const { files, judgedBy, refused, changed } = measureReport.result.parse(result);
        return [
            ...files,
            judgedBy === null ? "Nobody judged it yet." : `Judged by ${judgedBy}.`,
            ...refusedLines(refused),
            ...(changed.length > 0
                ? [`The file held other values than the analysis at: ${changed.join(", ")}. The analysis counts.`]
                : []),
        ].join("\n");
    },
    [measureMeter.name]: (result) => meterText(measureMeter.result.parse(result)),
    [measureTruth.name]: (result) => truthText(measureTruth.result.parse(result)),
    [measureClues.name]: (result) => cluesText(measureClues.result.parse(result)),
    [measurePreflight.name]: (result) => preflightText(measurePreflight.result.parse(result)),
    [measureSense.name]: (result) => {
        const { id, passes } = measureSense.result.parse(result);
        return [id, ...passLines(passes)].join("\n");
    },
    [measureRun.name]: (result) => {
        const answer = measureRun.result.parse(result);
        return [answer.id, ...passLines(answer.passes), readingsText(answer)].join("\n");
    },
    [measureShow.name]: (result) => showText(measureShow.result.parse(result)),
    [measureList.name]: (result) => {
        const { analyses } = measureList.result.parse(result);
        return analyses.length > 0
            ? table(
                  ["ID", "RECIPE", "VALUES", "VIDEO"],
                  analyses.map((entry) => [
                      entry.id,
                      entry.recipe,
                      entry.readings === null ? "not run" : String(entry.readings),
                      basename(entry.movie),
                  ])
              )
            : "No analysis is saved.";
    },
};

const saved = z.object({ id: z.string(), folder: z.string() });

/** The result of a method as the text that a person and an MCP client read. */
export function measureAnswer(method: string, result: unknown): string {
    const text = TEXT[method];

    if (text) {
        return text(result);
    }

    const { id, folder } = saved.parse(result);
    return `Saved in ${id}\n${folder}`;
}

export const isMeasureMethod = (method: string): boolean => MEASURE_METHODS.some((entry) => entry.name === method);
