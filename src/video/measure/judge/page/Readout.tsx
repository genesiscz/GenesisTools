// The page of a readout. It reads readout.json and pictures.json beside it; build it again with `tools artifact build`.
import {
    Badge,
    Callout,
    Card,
    Claim,
    Collapse,
    DataTable,
    FilterChips,
    Hero,
    Note,
    Page,
    Quote,
    Section,
} from "@artifact/kit";
import { type CSSProperties, createContext, useContext, useEffect, useState } from "react";
import type { Blank } from "../blank";
import type { Report } from "../report";
import type { SheetClue, SheetMoment, SheetRow } from "../sheet";

const clock = (sec: number): string => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const percent = (share: number): string => `${Math.round(100 * share)}%`;
const place = (id: string): string => `moment-${id.replace(/[^a-z0-9]+/gi, "-")}`;

/** The moment of each id that a proof can name: its own, and that of each of its values. */
const Moments = createContext<ReadonlyMap<string, SheetMoment>>(new Map());

/** A reason with a link to where its value stands. */
function Why({ id, why }: { id: string | null; why: string }) {
    const moment = useContext(Moments).get(id ?? "");

    if (!moment) {
        return (
            <>
                {why} {id ? <code className="text-xs">{id}</code> : null}
            </>
        );
    }

    return (
        <>
            {why}{" "}
            <a href={`#${place(moment.id)}`} className="whitespace-nowrap text-accent underline">
                at {clock(moment.fromSec)}
            </a>
        </>
    );
}

/** From 0 to 100 with 50 in the middle. One colour only: a green and a red half would read as an answer. */
function MeterScale({ meter }: { meter: SheetMoment["meter"] }) {
    const { value, low, high, title } = meter;
    const band: CSSProperties | null =
        low === null || high === null ? null : { left: `${low}%`, width: `${Math.max(high - low, 0.5)}%` };
    return (
        <figure className="my-3" aria-label={`Lie meter: ${title}`}>
            <div className="relative h-9">
                <div className="absolute inset-x-0 top-4 h-1 rounded-full bg-panel-2" />
                {band ? (
                    <div
                        className="absolute top-3 h-3 rounded-full"
                        style={{ ...band, background: "color-mix(in srgb, var(--accent) 35%, transparent)" }}
                    />
                ) : null}
                <div className="absolute top-2 h-5 w-px bg-line-2" style={{ left: "50%" }} />
                {value === null ? null : (
                    <div
                        className="absolute top-1.5 h-6 w-1.5 -translate-x-1/2 rounded-full bg-accent"
                        style={{ left: `${value}%` }}
                    />
                )}
            </div>
            <figcaption className="relative h-5 font-mono text-xs text-dim">
                <span className="absolute left-0">more often in truths</span>
                <span className="absolute left-1/2 hidden -translate-x-1/2 sm:block">says nothing</span>
                <span className="absolute right-0">more often in lies</span>
            </figcaption>
        </figure>
    );
}

/** How much each clue pushed, to its side of the middle. */
function Shares({ shares }: { shares: SheetMoment["meter"]["shares"] }) {
    return (
        <ul className="my-3 space-y-1.5">
            {shares.map((share) => (
                <li
                    key={share.clue}
                    className="grid grid-cols-[1fr_7rem] items-center gap-x-3 gap-y-0.5 text-sm md:grid-cols-[minmax(9rem,1fr)_7rem_2fr]"
                >
                    <span className={share.counts ? "text-ink" : "text-dim"}>{share.title}</span>
                    <span className="relative h-2 rounded-full bg-panel-2" role="img" aria-label={share.says}>
                        <span className="absolute inset-y-0 left-1/2 w-px bg-line-2" />
                        {share.part > 0 ? (
                            <span
                                className="absolute inset-y-0 rounded-full bg-accent"
                                style={
                                    share.leans === "away"
                                        ? { right: "50%", width: percent(share.part / 2) }
                                        : { left: "50%", width: percent(share.part / 2) }
                                }
                            />
                        ) : null}
                    </span>
                    <span className="col-span-2 text-dim md:col-span-1">
                        {share.leans === "nothing" ? `${share.says}: ${share.because}` : share.because}
                    </span>
                </li>
            ))}
        </ul>
    );
}

function Judged({ judge, by }: { judge: Blank; by: string | null }) {
    if (judge.description === null) {
        return null;
    }

    return (
        <div className="mt-4 border-t border-line pt-3">
            <div className="mb-1 font-mono text-xs text-dim">
                Written by {by ?? "a reader"}. The percentage says how sure the writer is that this follows from its
                proofs.
            </div>
            <Claim tone="info" confidence={judge.confidence === null ? undefined : Math.round(100 * judge.confidence)}>
                {judge.description}
            </Claim>
            <div className="grid gap-4 text-sm md:grid-cols-2">
                <div>
                    <div className="font-medium text-ink">Proofs</div>
                    <ul className="mt-1 space-y-1 text-dim">
                        {judge.proofs.map(({ id, why }) => (
                            <li key={`${id}${why}`}>
                                <Why id={id} why={why} />
                            </li>
                        ))}
                    </ul>
                </div>
                <div>
                    <div className="font-medium text-ink">Against it</div>
                    <ul className="mt-1 space-y-1 text-dim">
                        {judge.against.map(({ id, why }) => (
                            <li key={`${id}${why}`}>
                                <Why id={id} why={why} />
                            </li>
                        ))}
                    </ul>
                </div>
            </div>
            {judge.settles ? <Note>{`What would settle it: ${judge.settles}`}</Note> : null}
        </div>
    );
}

/** Inside a moment its speaker stands in the title. Outside, each row says whose it is. */
function Rows({ rows, saysWho = false }: { rows: readonly SheetRow[]; saysWho?: boolean }) {
    return (
        <DataTable
            columns={[
                { key: "at", label: "At", mono: true },
                ...(saysWho ? [{ key: "who", label: "Who" }] : []),
                { key: "what", label: "What" },
                { key: "value", label: "Value", mono: true },
                { key: "error", label: "Error" },
                { key: "against", label: "Against the usual" },
            ]}
            rows={rows.map((row) => ({
                at: row.at,
                who: row.who,
                what: row.quote ? `${row.title}: “${row.quote}”` : row.title,
                value: row.value,
                error: row.error,
                against: row.standsOut
                    ? { text: `${row.against}. Stands out.`, tone: "info" as const }
                    : (row.against ?? ""),
            }))}
        />
    );
}

function Moment({ moment, by, picture }: { moment: SheetMoment; by: string | null; picture: string | undefined }) {
    const standOut = moment.rows.filter((row) => row.standsOut).length;
    const leaning = moment.meter.shares.filter(({ leans }) => leans !== "nothing").length;
    return (
        <div id={place(moment.id)} className="scroll-mt-16">
            <Card title={`${clock(moment.fromSec)} to ${clock(moment.toSec)}, ${moment.speaker}`}>
                <div className={picture ? "grid gap-5 md:grid-cols-[minmax(0,18rem)_1fr]" : ""}>
                    {picture ? (
                        <img
                            src={picture}
                            alt={`The middle of the moment at ${moment.at}`}
                            className="w-full rounded-card border border-line"
                        />
                    ) : null}
                    <div className="min-w-0">
                        {moment.question ? <div className="text-sm text-dim">Asked: {moment.question}</div> : null}
                        {moment.said ? <Quote>{moment.said}</Quote> : null}
                    </div>
                </div>
                <div className="mt-4 text-base font-semibold text-ink">Lie meter: {moment.meter.title}</div>
                <MeterScale meter={moment.meter} />
                <ul className="mb-4 space-y-1 text-sm text-dim">
                    {moment.meter.lines.map((line) => (
                        <li key={line}>{line}</li>
                    ))}
                </ul>
                <Collapse
                    summary="What the meter is made of"
                    meta={leaning > 0 ? `${leaning} of ${moment.meter.shares.length} clues lean` : "no clue leans"}
                    open={leaning > 0}
                >
                    <Shares shares={moment.meter.shares} />
                </Collapse>
                {moment.open.length > 0 ? (
                    <Collapse summary="Open questions about a fair comparison" meta={String(moment.open.length)}>
                        <ul className="space-y-1 text-sm text-dim">
                            {moment.open.map(({ id, asks, because }) => (
                                <li key={id}>
                                    <span className="text-ink">{asks}</span> {because}
                                </li>
                            ))}
                        </ul>
                    </Collapse>
                ) : null}
                {moment.rows.length > 0 ? (
                    <Collapse
                        summary="Measured values"
                        meta={
                            standOut > 0 ? `${moment.rows.length}, ${standOut} stand out` : String(moment.rows.length)
                        }
                    >
                        <Rows rows={moment.rows} />
                    </Collapse>
                ) : null}
                <Judged judge={moment.judge} by={by} />
            </Card>
        </div>
    );
}

/** The part of the movie as a strip, so that a reader sees where the moments stand. */
function Strip({ movie, moments }: Pick<Report, "movie" | "moments">) {
    const whole = Math.max(movie.toSec - movie.fromSec, 0.001);
    return (
        <nav aria-label="Moments in the video" className="relative my-4 h-8 rounded-card border border-line bg-panel">
            {moments.map(({ id, fromSec, toSec, meter }) => (
                <a
                    key={id}
                    href={`#${place(id)}`}
                    title={`${clock(fromSec)}: ${meter.title}`}
                    className="absolute inset-y-1 rounded bg-accent/40 hover:bg-accent focus-visible:outline-2 focus-visible:outline-info"
                    style={{
                        left: percent((fromSec - movie.fromSec) / whole),
                        width: `max(4px, ${percent((toSec - fromSec) / whole)})`,
                    }}
                >
                    <span className="sr-only">{clock(fromSec)}</span>
                </a>
            ))}
        </nav>
    );
}

const STRENGTHS = [
    { id: "good", label: "Good evidence", tone: "ok" },
    { id: "mixed", label: "Studies disagree", tone: "warn" },
    { id: "weak", label: "Weak evidence", tone: "neutral" },
    { id: "none", label: "Nothing found", tone: "neutral" },
] as const;

const values = ({ values, standOut }: SheetClue): string =>
    [
        `${values} ${values === 1 ? "value" : "values"}`,
        ...(standOut > 0 ? [`${standOut} ${standOut === 1 ? "stands" : "stand"} out`] : []),
    ].join(", ");

function ClueRow({ id, clue, by }: { id: string; clue: SheetClue; by: string | null }) {
    const strength = STRENGTHS.find((one) => one.id === clue.strength);
    return (
        <Collapse
            summary={
                <span className="inline-flex flex-wrap items-center gap-2">
                    {clue.title} {strength ? <Badge tone={strength.tone}>{strength.label}</Badge> : null}
                </span>
            }
            meta={values(clue)}
        >
            <div className="space-y-3 px-1 text-sm">
                <p className="text-ink">{clue.evidence}</p>
                <div className="grid gap-4 md:grid-cols-2">
                    <div>
                        <div className="font-medium text-ink">What it shows</div>
                        <p className="text-dim">{clue.shows}</p>
                    </div>
                    <div>
                        <div className="font-medium text-ink">What it does not show</div>
                        <p className="text-dim">{clue.showsNot}</p>
                    </div>
                    {clue.belief ? (
                        <>
                            <div>
                                <div className="font-medium text-ink">What people say</div>
                                <p className="text-dim">{clue.belief.says}</p>
                            </div>
                            <div>
                                <div className="font-medium text-ink">What studies found</div>
                                <p className="text-dim">{clue.belief.truth}</p>
                            </div>
                        </>
                    ) : null}
                </div>
                {clue.usualCauses.length > 0 ? (
                    <p className="text-dim">Everyday causes: {clue.usualCauses.join(", ")}.</p>
                ) : null}
                {clue.rules.map(({ detector, say, proof }) => (
                    <div key={detector} className="text-dim">
                        <p>How it is read: {say}.</p>
                        <p>How often that is right: {proof.join(" ")}</p>
                    </div>
                ))}
                <Judged judge={clue.judge} by={by} />
                <ul className="space-y-2">
                    {clue.sources.map(({ authors, year, title, url, read, quotes }) => (
                        <li key={`${id}${url}${title}`}>
                            <a href={url} className="text-accent underline">
                                {authors} ({year}). {title}
                            </a>{" "}
                            <span className="text-dim">{read === "part" ? "read in part" : `read: ${read}`}</span>
                            {quotes.map(({ where, quote }) => (
                                <div key={quote} className="border-l-2 border-line pl-3 text-dim">
                                    “{quote}” ({where})
                                </div>
                            ))}
                        </li>
                    ))}
                </ul>
            </div>
        </Collapse>
    );
}

function Clues({ clues, by }: { clues: Report["clues"]; by: string | null }) {
    const [shown, setShown] = useState<string[]>(STRENGTHS.map(({ id }) => id));
    const entries = Object.entries(clues);
    const count = (strength: string) => entries.filter(([, clue]) => clue.strength === strength).length;
    return (
        <Section title="Clues" intro="Each clue with its values, what research says of it, and how it is read.">
            <FilterChips
                label="Evidence"
                value={shown}
                onChange={setShown}
                items={STRENGTHS.filter(({ id }) => count(id) > 0).map(({ id, label }) => ({
                    id,
                    label,
                    count: count(id),
                }))}
            />
            <div className="mt-4">
                {entries
                    .filter(([, clue]) => shown.includes(clue.strength))
                    .map(([id, clue]) => (
                        <ClueRow key={id} id={id} clue={clue} by={by} />
                    ))}
            </div>
        </Section>
    );
}

async function read<T>(path: string): Promise<T> {
    const answer = await fetch(path);

    if (!answer.ok) {
        throw new Error(`${path}: ${answer.status}`);
    }

    return (await answer.json()) as T;
}

export default function Readout() {
    const [data, setData] = useState<{ report: Report; pictures: Record<string, string> } | { failed: string } | null>(
        null
    );

    useEffect(() => {
        Promise.all([read<Report>("./readout.json"), read<Record<string, string>>("./pictures.json")]).then(
            ([report, pictures]) => setData({ report, pictures }),
            (error: unknown) => setData({ failed: error instanceof Error ? error.message : String(error) })
        );
    }, []);

    if (data === null) {
        return <Page>{null}</Page>;
    }

    if ("failed" in data) {
        return (
            <Page>
                <Callout tone="err" title="The data of this page cannot be read">
                    {data.failed}
                </Callout>
            </Page>
        );
    }

    const { report, pictures } = data;
    const { movie, moments, whole, clues, fill, left, refused, changed } = report;
    const meter = moments[0]?.meter;
    const byId = new Map(
        moments.flatMap((moment) => [moment.id, ...moment.rows.map(({ id }) => id)].map((id) => [id, moment] as const))
    );
    return (
        <Page title={`Readout: ${movie.name}`}>
            <Moments value={byId}>
                <Hero
                    kicker="Readout"
                    title={movie.name}
                    chips={[
                        { k: "part", v: `${clock(movie.fromSec)} to ${clock(movie.toSec)}` },
                        { k: "moments", v: String(moments.length) },
                        { k: "clues", v: String(Object.keys(clues).length) },
                        { k: "judged by", v: fill.by ?? "nobody yet" },
                    ]}
                />
                {meter ? (
                    <Callout tone="warn" title="What the lie meter says">
                        {`${meter.means}\n\n${meter.tested}`}
                    </Callout>
                ) : null}
                {whole.judge.description === null ? null : (
                    <Card title="The whole part">
                        <Judged judge={whole.judge} by={fill.by} />
                    </Card>
                )}
                {changed.length > 0 ? (
                    <Callout tone="warn" title="The filled-in file held other values">
                        {`The values of the analysis stand here. They differ at: ${changed.join(", ")}.`}
                    </Callout>
                ) : null}
                {moments.length > 0 ? (
                    <Section title="Moments" note={left ?? undefined}>
                        <Strip movie={movie} moments={moments} />
                        <div className="space-y-5">
                            {moments.map((moment) => (
                                <Moment
                                    key={moment.id}
                                    moment={moment}
                                    by={fill.by}
                                    picture={moment.picture ? pictures[moment.picture] : undefined}
                                />
                            ))}
                        </div>
                    </Section>
                ) : null}
                {whole.rows.length > 0 ? (
                    <Section title="Values outside these moments">
                        <Rows rows={whole.rows} saysWho />
                    </Section>
                ) : null}
                <Clues clues={clues} by={fill.by} />
                {refused.length > 0 ? (
                    <Section title="Not taken" intro="What the judge wrote and the checks refused.">
                        <ul className="space-y-1 text-sm text-dim">
                            {refused.map(({ place: where, because }) => (
                                <li key={where}>
                                    <span className="text-ink">{where}</span>: {because.join("; ")}
                                </li>
                            ))}
                        </ul>
                    </Section>
                ) : null}
            </Moments>
        </Page>
    );
}
