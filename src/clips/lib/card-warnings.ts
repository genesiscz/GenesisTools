import { formatTimecode } from "@genesiscz/utils/format";
import type { ClipCard, MovieLost } from "./clip-card";
import { EFFECTS } from "./director";
import { factsOf, readFacts } from "./facts";
import { fileMemory } from "./file-memory";
import { factsPathFor, proposalsPathFor } from "./paths";
import { readProposals } from "./proposals";
import { playedAt, playedSec, type StageMovie, secondIn } from "./stage-movie";

/**
 * What warns about a clip and changes nothing by itself. The warnings were written about the clip's own movie. A person
 * sees them beside the finished one, so each has the second at which it happens there, and one whose seconds were cut away
 * is none any more.
 */

const MOST_CLIPS = 700;
const GUARDS = new Map(EFFECTS.filter((effect) => effect.guard).map((effect) => [effect.id, effect.title]));
const MUSIC = "music-warning";

interface Raw {
    kind: string;
    short: string;
    say: string;
    atSec: number;
}

const written = fileMemory<Raw[]>(MOST_CLIPS);
const music = fileMemory<Array<{ fromSec: number; toSec: number }>>(MOST_CLIPS);
const clock = (sec: number) => formatTimecode(sec, { hours: "auto" });
/** " at 54.4 s", " at 2 to 6 s": the time of the clip's own movie in a sentence. */
const AT = / at (\d+(?:\.\d+)?)(?: to (\d+(?:\.\d+)?))? s\b/u;
/** A cut is named by a rounded second, and that can lie a little beside the part that is kept. */
const BESIDE = [0, 0.06, -0.06];

function musicOf(movie: string, stage: StageMovie | null, row: Raw): ClipCard["warnings"] {
    const parts =
        music(factsPathFor(movie), () => {
            const facts = readFacts(movie);
            return facts ? factsOf(facts, "sound").filter(({ label }) => label === "music") : [];
        }) ?? [];

    const spans = stage?.spans;

    if (!spans || parts.length === 0) {
        return [row];
    }

    const heard = parts.flatMap((part) => playedAt(spans, part));
    const sec = Math.round(heard.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0));
    const say = `Music plays for ${sec} of its ${Math.round(playedSec(spans))} s. The app does not know which song. A known one can get the post muted or blocked.`;
    return sec >= 1 ? [{ kind: MUSIC, short: `${sec} s of music`, say, atSec: heard[0].fromSec }] : [];
}

function onStage(row: Raw, stage: StageMovie | null): ClipCard["warnings"] {
    const spans = stage?.spans;

    if (!spans) {
        return [row];
    }

    const [, named, end] = AT.exec(row.say) ?? [];
    const wanted = named === undefined ? row.atSec : Number(named);
    // Of a stretch whose start is cut away, the first second that still plays counts.
    const at =
        BESIDE.map((by) => secondIn(spans, wanted + by)).find((sec) => sec !== null) ??
        (end === undefined ? undefined : playedAt(spans, { fromSec: wanted, toSec: Number(end) })[0]?.fromSec);
    return at === undefined || at === null ? [] : [{ ...row, atSec: at, say: row.say.replace(AT, ` at ${clock(at)}`) }];
}

/** A movie that lost parts comes first: everything else is about a clip that is whole. */
export function warningsOf(movie: string, stage: StageMovie | null, lost: MovieLost | null): ClipCard["warnings"] {
    const rows = written(proposalsPathFor(movie), () =>
        (readProposals(movie)?.proposals ?? [])
            .filter(({ effect, state }) => GUARDS.has(effect) && state === "proposed")
            .map(({ effect, reason, atSec }) => {
                const seconds = effect === MUSIC ? /(\d+) of \d+ s/u.exec(reason) : null;
                const short = seconds ? `${seconds[1]} s of music` : (GUARDS.get(effect) ?? effect);
                return { kind: effect, short, say: reason, atSec };
            })
    );
    const holes = lost && {
        ...{ kind: "holes", short: `${lost.missingSec.toFixed(1)} s are missing`, say: lost.say },
        atSec: stage?.spans ? secondIn(stage.spans, lost.atSec) : lost.atSec,
    };
    return [
        ...(holes ? [holes] : []),
        ...(rows ?? []).flatMap((row) => (row.kind === MUSIC ? musicOf(movie, stage, row) : onStage(row, stage))),
    ];
}
