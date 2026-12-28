import { sharedArea, showsAll } from "../crop";
import type { Box, FactsFile } from "../facts";
import type { LayoutSpan } from "../layout";
import { type PlacedPart, partsOf } from "./arrange";
import { holdsHead, type Span, windowsOf } from "./beats";
import { isFull, isPerson } from "./layouts";
import { cutBy, headFactsIn, personsIn } from "./persons";
import type { SceneSpan } from "./spans";
import { boardsOf, cutsText, isPageOfLines, readIn } from "./wide-game";

/** What a careful editor would send back in a wide picture. A layout with one of these faults gives way to a plainer one. */

/** In so many looks a head may lie outside: he leans for a moment. */
const LEANS = 0.12;
/** A corner of the window that a rounded box leaves in the picture of the game. */
const TRACE = 0.002;
/** Who stands in front of the game may show an arm there, and never so much of his face beside the large one. */
const FACE_TWICE = 0.25;

function overlap(a: Box, b: Box): number {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return Math.max(0, width) * Math.max(0, height);
}

/** The cap or the chin of somebody is cut by the part that shows him. */
function cutsFace(facts: FactsFile, span: Span, part: PlacedPart, camera: Box): boolean {
    const heads = headFactsIn(facts, span, isPerson(part.part) ? part.source : camera);
    const out = heads.filter(({ box }) => !holdsHead(part.source, camera, box));
    return out.length > LEANS * heads.length;
}

export type Fault =
    | "a face is cut"
    | "somebody is cut away"
    | "the camera shows twice"
    | "a board is cut"
    | "a page is cut"
    | "a text is cut";

export function faultsOf(span: LayoutSpan, scene: SceneSpan, facts: FactsFile): Fault[] {
    const parts = partsOf(span).filter(({ role }) => !role);
    const windows = windowsOf(scene);
    const { camera } = scene.boxes;
    const games = parts.filter(({ part }) => part === "game");
    const faces = parts.filter(({ part }) => part.startsWith("camera"));
    const faults: Fault[] = [];
    const showsTwice = (game: Box, window: Box, isCutOut: boolean) => {
        const heads = isCutOut ? headFactsIn(facts, span, window) : [];
        const seen = heads.filter(({ box }) => overlap(game, box) > FACE_TWICE * box.width * box.height);
        return isCutOut ? seen.length > LEANS * heads.length : overlap(game, window) > TRACE;
    };

    if (games.some(({ source }) => windows.some((window) => showsTwice(source, window, scene.cutOut)))) {
        faults.push("the camera shows twice");
    }

    const boards = boardsOf(facts, span, windows);
    const texts = readIn(facts, span, windows);

    if (games.some(({ source }) => boards.some((box) => !showsAll(source, box)))) {
        faults.push("a board is cut");
    }

    // Beside a large face half of the game is gone, and with it half of a page.
    if (span.layout === "face-beside" && isPageOfLines(facts, span)) {
        faults.push("a page is cut");
    }

    if (games.some(({ source }) => cutsText(source, texts))) {
        faults.push("a text is cut");
    }

    if (!camera || faces.length === 0) {
        return faults;
    }

    const own = faces.filter((face) => overlap(face.source, camera) > 0);
    const isPair = own.length > 1;

    if (own.some((face) => cutsFace(facts, span, face, camera)) && !isPair) {
        faults.push("a face is cut");
    }

    const lost = personsIn(facts, span, camera).filter((person) =>
        own.every(({ source }) => cutBy([person], source) > 0)
    );

    if (lost.length > 0) {
        faults.push("somebody is cut away");
    }

    return faults;
}

/** Two scenes with the same small cameras at the same places. */
export function sameWindows(a: SceneSpan, b: SceneSpan): boolean {
    const [first, second] = [windowsOf(a), windowsOf(b)];
    return (
        isFull(a.boxes.camera) === isFull(b.boxes.camera) &&
        first.length === second.length &&
        first.every((window, index) => sharedArea(window, second[index]) > 0.9)
    );
}
