import { openClip } from "../clip-state";
import { type SignalSource, type SignalSpan, signalIds, signalSource } from "../conditions/signal-adapters";
import { setStage } from "../stage";

const round = (value: number) => Math.round(value * 100) / 100;
const MOST = 6;

export interface SignalsAnswer {
    /** Those that show in the clip, the strongest first. */
    signals: SignalRow[];
    /** The names of those with no moment here; signals({ signal }) says why one has none. */
    quiet?: string;
}

export interface SignalRow {
    signal: string;
    /** The strongest first; empty when it never shows, and then `none` says so. */
    moments: Array<{ from: number; to: number; strong: number; sure: number; what: string }>;
    more?: number;
    none?: string;
}

export interface SignalQuestion {
    from?: number;
    to?: number;
    /** Only this one, with all its moments. */
    signal?: string;
    /** Leaves out what is weaker, 0..1. */
    least?: number;
}

const rowOf = (signal: string, { none }: SignalSource, spans: readonly SignalSpan[], most: number): SignalRow => ({
    signal,
    moments: [...spans]
        .sort((a, b) => b.score - a.score || a.fromSec - b.fromSec)
        .slice(0, most)
        .map(({ fromSec, toSec, score, sure, say }) => ({
            from: round(fromSec),
            to: round(toSec),
            strong: round(score),
            sure: round(sure),
            what: say,
        })),
    ...(spans.length > most ? { more: spans.length - most } : {}),
    ...(spans.length === 0 ? { none } : {}),
});

/** What the effects can react to in this clip: laughs, shouts, a face that leans in, a change of the picture. */
export async function signalsOf(
    movie: string,
    { from = 0, to = Number.POSITIVE_INFINITY, signal, least = 0.2 }: SignalQuestion = {}
): Promise<SignalsAnswer> {
    const { facts } = setStage((await openClip(movie)).input);
    const ids = signalIds(facts);
    const wanted = ids.filter((id) => !signal || id === signal);

    if (wanted.length === 0) {
        throw new Error(`No signal "${signal}" was read on this clip. There are: ${ids.join(", ")}`);
    }

    const rows = wanted.map((id) => {
        const source = signalSource(id);
        const spans = source
            .spans(facts)
            .filter((span) => span.score >= least && span.toSec >= from && span.fromSec <= to);
        return rowOf(id, source, spans, signal ? spans.length : MOST);
    });
    const strongest = ({ moments }: SignalRow) => moments[0]?.strong ?? 0;
    // Whoever asks for one signal wants to read why it has nothing.
    const [shown, quiet] = signal ? [rows, []] : [rows.filter(strongest), rows.filter((row) => !strongest(row))];
    return {
        signals: shown.sort((a, b) => strongest(b) - strongest(a)),
        ...(quiet.length > 0 ? { quiet: quiet.map((row) => row.signal).join(", ") } : {}),
    };
}
