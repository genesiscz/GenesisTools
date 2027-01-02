import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildSingleFile } from "@app/artifact/lib/build";
import { resolveTemplateDir } from "@app/artifact/lib/templates";
import { formatDateTime } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { type BlockInput, json2md } from "@genesiscz/utils/json2md";
import { sayTime } from "@genesiscz/utils/video/measure/say";
import { READOUT } from "../name";
import { type Blank, isEmpty } from "./blank";
import type { Sheet, SheetMark, SheetMoment, SheetRow } from "./sheet";

/** What stands on a page beside the sheet: who filled in the blanks, and what was not taken. */
export interface Report extends Sheet {
    refused: Array<{ place: string; because: string[] }>;
    changed: string[];
}

const SCALE = 20;

/** The meter as one line of text, for a place that draws no picture. */
function scaleOf({ value, low, high }: SheetMoment["meter"]): string {
    if (low === null || high === null) {
        return "";
    }

    const place = (one: number) => Math.round((one / 100) * SCALE);
    return Array.from({ length: SCALE + 1 }, (_, i) => {
        if (value !== null && i === place(value)) {
            return "●";
        }

        return i >= place(low) && i <= place(high) ? "━" : i === SCALE / 2 ? "┼" : "·";
    }).join("");
}

function judgeBlocks(judge: Blank, by: string | null): BlockInput {
    if (isEmpty(judge)) {
        return [];
    }

    const sure =
        judge.confidence === null
            ? ""
            : ` (${Math.round(100 * judge.confidence)}% sure that this follows from its proofs)`;
    return {
        callout: {
            kind: "quote",
            title: `${by ?? "A reader"}${sure}`,
            body: [
                { p: judge.description ?? "" },
                {
                    ul: [
                        ...judge.proofs.map(({ id, why }) => `Proof: ${why} (\`${id}\`)`),
                        ...judge.against.map(({ id, why }) => `Against: ${why}${id ? ` (\`${id}\`)` : ""}`),
                    ],
                },
                ...(judge.settles ? [{ p: `What would settle it: ${judge.settles}` }] : []),
            ],
        },
    };
}

const rowsTable = (rows: readonly SheetRow[], { saysWho = false } = {}): BlockInput =>
    rows.length === 0
        ? []
        : {
              table: {
                  rows: rows.map((row) => ({
                      At: row.at,
                      ...(saysWho ? { Who: row.who } : {}),
                      What: row.title,
                      Value: row.value,
                      Error: row.error,
                      "Against the usual": row.against ?? "",
                      "Stands out": row.against === null ? "" : row.standsOut ? "yes" : "no",
                      Said: row.quote ?? "",
                  })),
              },
          };

const marksList = (marks: readonly SheetMark[]): BlockInput =>
    marks.length === 0
        ? []
        : {
              ul: marks.map(
                  (mark) =>
                      `${mark.asks} ${mark.quotes.map(({ at, quote }) => `${at} "${quote}"`).join(" and ")}, by ${mark.by}`
              ),
          };

const momentBlocks = (moment: SheetMoment, by: string | null): BlockInput => [
    { h3: `${sayTime(moment.fromSec)} to ${sayTime(moment.toSec)}, ${moment.speaker}` },
    ...(moment.picture ? [{ img: { source: moment.picture, alt: `The middle of the moment at ${moment.at}` } }] : []),
    ...(moment.question ? [{ p: `Asked: ${moment.question}` }] : []),
    ...(moment.said ? [{ blockquote: moment.said }] : []),
    { p: `**Lie meter: ${moment.meter.title}** ${scaleOf(moment.meter)}`.trim() },
    {
        ul: [
            ...moment.meter.lines,
            ...moment.meter.shares.map((share) => `${share.title}: ${share.says}, ${share.because}`),
        ],
    },
    ...(moment.open.length > 0
        ? [
              { p: "Open questions about a fair comparison:" },
              { ul: moment.open.map(({ asks, because }) => `${asks} (${because})`) },
          ]
        : []),
    rowsTable(moment.rows),
    marksList(moment.marks),
    judgeBlocks(moment.judge, by),
];

/** The report as Markdown, from the same data as the page. */
export function markdownOf(report: Report): string {
    const { movie, clues, moments, whole, fill, left, refused, changed } = report;
    const meter = moments[0]?.meter;
    return json2md(
        [
            {
                p: `${movie.name}, ${sayTime(movie.fromSec)} to ${sayTime(movie.toSec)}. Written ${formatDateTime(new Date(report.made))}.`,
            },
            ...(meter
                ? [
                      {
                          callout: {
                              kind: "warning" as const,
                              title: "What the lie meter says",
                              body: [{ p: meter.means }, { p: meter.tested }],
                          },
                      },
                  ]
                : []),
            judgeBlocks(whole.judge, fill.by),
            ...(changed.length > 0
                ? [
                      {
                          p: `The file that was filled in holds other values than the analysis at: ${changed.join(", ")}. The values of the analysis stand here.`,
                      },
                  ]
                : []),
            ...(moments.length > 0 ? [{ h2: "Moments" }] : []),
            ...(left ? [{ p: left }] : []),
            ...moments.map((moment) => momentBlocks(moment, fill.by)),
            ...(whole.rows.length + whole.marks.length > 0
                ? [
                      { h2: "Values outside these moments" },
                      rowsTable(whole.rows, { saysWho: true }),
                      marksList(whole.marks),
                  ]
                : []),
            { h2: "Clues" },
            ...Object.entries(clues).map(
                ([id, clue]): BlockInput => [
                    { h3: `${clue.title} (${id})` },
                    {
                        ul: [
                            `Shows: ${clue.shows}`,
                            `Does not show: ${clue.showsNot}`,
                            `Evidence: ${clue.evidence}`,
                            ...clue.rules.flatMap(({ say, proof }) => [`Rule: ${say}`, ...proof]),
                            ...(clue.usualCauses.length > 0 ? [`Everyday causes: ${clue.usualCauses.join("; ")}`] : []),
                        ],
                    },
                    judgeBlocks(clue.judge, fill.by),
                    {
                        details: {
                            summary: `${clue.sources.length} sources`,
                            body: {
                                ul: clue.sources.map(
                                    ({ authors, year, title, url }) => `${authors} (${year}). [${title}](${url})`
                                ),
                            },
                        },
                    },
                ]
            ),
            ...(refused.length > 0
                ? [{ h2: "Not taken" }, { ul: refused.map(({ place, because }) => `${place}: ${because.join("; ")}`) }]
                : []),
        ],
        { title: `${READOUT.title}: ${movie.name}` }
    );
}

export const REPORT_KINDS = ["md", "html"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

const PAGE = join(import.meta.dir, "page", "Readout.tsx");

/** The pictures as text, because a page that is one file has nothing beside it. */
function picturesIn({ moments }: Report, folder: string): Record<string, string> {
    return Object.fromEntries(
        moments.flatMap(({ picture }) => {
            const path = picture && join(folder, picture);
            return path && existsSync(path)
                ? [[picture, `data:image/jpeg;base64,${readFileSync(path).toString("base64")}`]]
                : [];
        })
    );
}

/** Writes the data, the Markdown and the page into a folder. The page is one file that needs no server and no network. */
export async function writeReport(
    report: Report,
    folder: string,
    kinds: readonly ReportKind[] = REPORT_KINDS
): Promise<string[]> {
    mkdirSync(folder, { recursive: true });
    const data = join(folder, "readout.json");
    writeFileSync(data, `${SafeJSON.stringify(report, null, 2)}\n`);
    /** What a person opens stands first. */
    const written = [data];

    if (kinds.includes("md")) {
        const path = join(folder, "readout.md");
        writeFileSync(path, markdownOf(report));
        written.unshift(path);
    }

    if (kinds.includes("html")) {
        // The page stands beside its data, so a person can change it and build it again with `tools artifact`.
        const page = join(folder, "readout.tsx");
        copyFileSync(PAGE, page);
        writeFileSync(join(folder, "pictures.json"), SafeJSON.stringify(picturesIn(report, folder)));
        const { outPath } = await buildSingleFile({
            dir: dirname(page),
            entry: "readout.tsx",
            out: join(folder, "readout.html"),
            embedScope: "referenced",
            // Light or dark, as the Mac of the reader is.
            templateDir: resolveTemplateDir("auto"),
        });
        written.unshift(outPath, page);
    }

    return written;
}
