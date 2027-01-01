import type { Size } from "../crop";
import type { Box, FactsFile } from "../facts";
import { stillIn } from "../game-view";
import type { Span } from "./beats";
import { inFront } from "./persons";

/**
 * A camera that fills the picture has no corner to move him to: the lists and bars that the stream writes over him stay
 * in the picture unless it comes closer. So the window of the camera between the texts, when the heads fit into it.
 */

/** A text is one of the edges of the stream when it ends above this, or starts below the other. */
const TOP_EDGE = 0.25;
const BOTTOM_EDGE = 0.8;
/** A bar at the foot that changes its words is one line after the other. Lower than this, and for this long, it is a bar. */
const BAR_AT = 0.9;
const BAR_SHARE = 0.5;
/** One reading of a line stands for the second after it. */
const READ_SEC = 1;
/** The reader boxes the letters. A bar or a plate reaches further, most of all at the bottom. */
const UNDER_TEXT = 0.012;
const OVER_BAR = 0.025;
/** A window smaller than this shows him too large and soft. */
const LEAST_HEIGHT = 0.65;
/** In so many of the looks a head may lie outside: he leans for a moment (as in wide-faults.ts). */
const LEANS = 0.12;
/** A head that the edge of the stream cuts already cannot be kept whole by any window. */
const AT_SIDE = 0.02;
/** A side or an edge of a head may go past the window by this much. */
const SLACK = 0.005;
const STEP = 0.005;

export type Closer = { crop: Box } | { why: string };

const fit = (value: number) => Math.round(value * 1e4) / 1e4;

/** The heads of each look at once: a window that cuts one of two people is cut. */
function looksAtHeads(facts: FactsFile, span: Span): Box[][] {
    const looks = new Map<number, Box[]>();
    const now = facts.facts.flatMap((fact) =>
        fact.kind === "head" && fact.atSec >= span.fromSec && fact.atSec <= span.toSec ? [fact] : []
    );

    for (const fact of inFront(now)) {
        const { x, width } = fact.box;

        if (x > AT_SIDE && x + width < 1 - AT_SIDE) {
            looks.set(fact.atSec, [...(looks.get(fact.atSec) ?? []), fact.box]);
        }
    }

    return [...looks.values()];
}

/**
 * The lines of a bar along the foot, when a line of it stands there in most of the looks. A look is a second that plays, so
 * what the clip cuts out does not count.
 */
function footLines(facts: FactsFile, span: Span): Box[] {
    // Only what can stand in this stretch: a bar of an earlier part of the clip may have stood higher.
    const lines = facts.facts.flatMap((fact) =>
        fact.kind === "screen-text" &&
        fact.box.y >= BAR_AT &&
        fact.atSec <= span.toSec &&
        (fact.toSec ?? fact.atSec) + READ_SEC >= span.fromSec
            ? [fact]
            : []
    );
    const seconds = facts.facts.flatMap((fact) =>
        fact.kind === "head" && fact.atSec >= span.fromSec && fact.atSec <= span.toSec ? [fact.atSec] : []
    );
    const covered = seconds.filter((at) =>
        lines.some(({ atSec, toSec = atSec }) => at >= atSec && at <= toSec + READ_SEC)
    );
    return covered.length > 0 && covered.length >= BAR_SHARE * seconds.length ? lines.map(({ box }) => box) : [];
}

/** Null: no text of the stream stands at its upper or lower edge, so there is nothing to leave out. */
export function closerCamera({
    facts,
    span,
    source,
    aspect,
}: {
    facts: FactsFile;
    span: Span;
    source: Size;
    /** The width over the height of the finished picture. */
    aspect: number;
}): Closer | null {
    const texts = stillIn(facts, span, []);
    const above = texts.filter(({ y, height }) => y + height <= TOP_EDGE);
    const below = [...texts.filter(({ y }) => y >= BOTTOM_EDGE), ...footLines(facts, span)];

    if (above.length === 0 && below.length === 0) {
        return null;
    }

    const top = above.length > 0 ? Math.max(...above.map(({ y, height }) => y + height)) + UNDER_TEXT : 0;
    const bottom = below.length > 0 ? Math.min(...below.map(({ y }) => y)) - OVER_BAR : 1;
    const height = bottom - top;
    const width = (height * source.height * aspect) / source.width;
    const stays = (why: string): Closer => ({
        why: `the lists and bars of the stream stay, because ${why}`,
    });

    if (height < LEAST_HEIGHT) {
        return stays("too little of the camera is left between them");
    }

    const looks = looksAtHeads(facts, span);

    if (looks.length === 0) {
        return stays("nobody was seen, so a closer window could cut a head");
    }

    const isCut = (head: Box, x: number) =>
        head.x < x - SLACK ||
        head.x + head.width > x + width + SLACK ||
        head.y < top - SLACK ||
        head.y + head.height > bottom + SLACK;
    const all = looks.flat();
    const usual = all.map(({ x, width: wide }) => x + wide / 2).sort((a, b) => a - b)[Math.floor(all.length / 2)];
    let best = { x: 0, cut: Number.POSITIVE_INFINITY, away: Number.POSITIVE_INFINITY };

    for (let x = 0; x <= Math.max(0, 1 - width) + 1e-9; x += STEP) {
        const cut = looks.filter((heads) => heads.some((head) => isCut(head, x))).length;
        const away = Math.abs(x + width / 2 - usual);

        if (cut < best.cut || (cut === best.cut && away < best.away)) {
            best = { x, cut, away };
        }
    }

    return width <= 1 && best.cut <= LEANS * looks.length
        ? { crop: { x: fit(best.x), y: fit(top), width: fit(width), height: fit(height) } }
        : stays("a closer window between them would cut a head");
}
