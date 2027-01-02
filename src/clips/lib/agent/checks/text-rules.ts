import { isStarterText } from "@genesiscz/utils/recording-editor/check";
import type { Box } from "../../facts";
import { overlap } from "../../place-text";
import { LAST_ZONE, LOW_ZONE } from "../../safe-zone";
import { playingsOf, playsAt } from "../clock";
import { type DrawnText, type Evidence, LOOK } from "./evidence";
import type { Finding } from "./finding";

const PHONE_WIDTH = 360;
/** Letters lower than this on a phone are not read while a clip plays. */
const PHONE_PX = { least: 11, good: 14 };
const SHORT_TEXT = 12;
/** Subtitle guides ask for at most 17 letters a second; a clip with sound can go a little above it. */
const MOST_LETTERS_PER_SEC = 21;
const FACE_SHARE = 0.06;
const FACE_NEAR_SEC = 0.5;
/** Black or white text needs this much difference to what is behind it (WCAG for large text is 3). */
const LEAST_CONTRAST = 2.2;

const area = (box: Box) => box.width * box.height;
const shared = (a: Box, b: Box) => {
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return Math.max(0, width) * Math.max(0, height);
};
const inside = (box: Box, zone: Box) =>
    box.x >= zone.x - 0.005 &&
    box.y >= zone.y - 0.005 &&
    box.x + box.width <= zone.x + zone.width + 0.005 &&
    box.y + box.height <= zone.y + zone.height + 0.005;
export const short = (text: string) => (text.length > 32 ? `${text.slice(0, 31)}…` : text).replace(/\s+/gu, " ");

/** When a text shows, by the result's seconds; null when its part is cut. */
export function playsOf({ project }: Evidence, { note }: DrawnText): { fromSec: number; toSec: number } | null {
    const fromSec = playsAt(project, note.startUs / 1e6);
    const toSec = playsAt(project, note.endUs / 1e6 - 0.05);
    return fromSec === null || toSec === null || toSec <= fromSec ? null : { fromSec, toSec };
}

const facesIn = ({ faces }: Evidence, fromSec: number, toSec: number) =>
    (faces ?? []).filter(({ atSec }) => atSec >= fromSec - FACE_NEAR_SEC && atSec <= toSec + FACE_NEAR_SEC);

/** The sensor's box ends at the eyebrows; a text on the hair or the hat looks as wrong as one on the nose. */
const headOf = (face: Box): Box => ({ ...face, y: face.y - face.height * 0.5, height: face.height * 1.5 });

/** The nearest height where texts that follow one another cover no face, no other text and no button of an app. */
export function freeHeight(
    evidence: Evidence,
    texts: readonly DrawnText[],
    span: { fromSec: number; toSec: number },
    alsoTaken: readonly Box[] = []
): number | null {
    const [text] = texts;
    const own = new Set(texts.map((item) => item.note));
    const taken = [
        ...alsoTaken,
        ...facesIn(evidence, span.fromSec, span.toSec).map((face) => headOf(face.box)),
        ...evidence.texts
            .filter(
                ({ note }) =>
                    !own.has(note) &&
                    texts.some((item) => note.startUs < item.note.endUs && note.endUs > item.note.startUs)
            )
            .map((other) => other.box),
    ];
    const widest = texts.reduce((a, b) => (b.box.width > a.box.width ? b : a)).box;
    const steps = Array.from({ length: 36 }, (_, index) => 0.1 + index * 0.02);
    const free = (zone: Box) =>
        steps
            .map((y) => ({ y, box: { ...widest, y: y - widest.height / 2 } }))
            .filter(({ box }) => box.y >= zone.y && box.y + box.height <= zone.y + zone.height)
            .filter(({ box }) => !taken.some((other) => overlap(box, other)))
            .sort((a, b) => Math.abs(a.y - text.note.y) - Math.abs(b.y - text.note.y))[0]?.y ?? null;
    return free(LOW_ZONE) ?? free(LAST_ZONE);
}

export const moved = (texts: readonly DrawnText[], y: number) => ({
    say: `moves the text to ${Math.round(y * 100)}% of the height`,
    ops: texts.map(({ note }) => ({ op: "setText" as const, id: note.id, y: Math.round(y * 1000) / 1000 })),
});

/** A text of the clip that lies on a face in the finished picture. */
export function textOverFace(evidence: Evidence): Finding[] {
    return evidence.texts.flatMap((text): Finding[] => {
        const span = text.note.behind ? null : playsOf(evidence, text);
        const hits = span
            ? facesIn(evidence, span.fromSec, span.toSec)
                  .map((face) => ({ ...face, share: shared(face.box, text.box) / area(face.box) }))
                  .filter(({ share }) => share >= FACE_SHARE)
            : [];
        const worst = hits.sort((a, b) => b.share - a.share)[0];

        if (!span || !worst || hits.length < 2) {
            return [];
        }

        const y = freeHeight(evidence, [text], span);
        return [
            {
                rule: "text-over-face",
                playsSec: Math.max(span.fromSec, Math.min(span.toSec, worst.atSec)),
                sees: `"${short(text.note.text)}" lies over a face (${Math.round(worst.share * 100)}% of it)`,
                weight: worst.share > 0.2 ? "stops" : "fix",
                marks: [text.box, worst.box],
                ...(y === null
                    ? { advice: "Make the text smaller or shorter: no free place is large enough" }
                    : { repair: moved([text], y) }),
            },
        ];
    });
}

interface OutsideText extends DrawnText {
    span: { fromSec: number; toSec: number };
    cut: boolean;
    right: boolean;
}

/** Texts that take turns at one place, such as a counter, are one thing to see and one thing to move. */
const NEXT_WITHIN_SEC = 0.6;

function outsideTexts(evidence: Evidence): OutsideText[][] {
    const groups: OutsideText[][] = [];
    const texts = evidence.texts.flatMap((text): OutsideText[] => {
        const span = playsOf(evidence, text);
        const { box } = text;
        const cut = box.x < 0 || box.x + box.width > 1 || box.y < 0 || box.y + box.height > 1;
        const right = box.x + box.width > LAST_ZONE.x + LAST_ZONE.width + 0.005;
        return !span || text.note.behind || inside(box, LOW_ZONE) ? [] : [{ ...text, span, cut, right }];
    });

    for (const text of texts.sort((a, b) => a.span.fromSec - b.span.fromSec)) {
        const group = groups.find((items) => {
            const last = items[items.length - 1];
            const gap = text.span.fromSec - last.span.toSec;
            return (
                Math.abs(gap) < NEXT_WITHIN_SEC &&
                last.cut === text.cut &&
                last.right === text.right &&
                Math.abs(last.note.y - text.note.y) < 0.02
            );
        });

        if (group) {
            group.push(text);
        } else {
            groups.push([text]);
        }
    }

    return groups;
}

/** A text under the buttons and the caption of an app, or over the edge. */
export function textOutside(evidence: Evidence): Finding[] {
    return outsideTexts(evidence).flatMap((group): Finding[] => {
        const [{ box, note, cut, right, span: first }] = group;
        const span = { fromSec: first.fromSec, toSec: group[group.length - 1].span.toSec };
        const y = freeHeight(evidence, group, span);
        const isLow = group.every((text) => inside(text.box, LAST_ZONE));

        // A counter at the lower edge of what an app leaves free stays there when there is no better place.
        if (isLow && (y === null || Math.abs(y - note.y) < 0.05)) {
            return [];
        }

        const where = right
            ? "under the buttons on the right"
            : box.y < LOW_ZONE.y
              ? "under the bar at the top"
              : "under the name and the caption at the bottom";
        const what = `"${short(note.text)}"${group.length > 1 ? ` and ${group.length - 1} more after it` : ""}`;
        return [
            {
                rule: "text-outside",
                playsSec: (first.fromSec + first.toSec) / 2,
                sees:
                    group.length > 1
                        ? `${what} ${cut ? "go over the edge of the picture" : `stand ${where} of TikTok, Reels and Shorts`}`
                        : `${what} ${cut ? "goes over the edge of the picture" : `stands ${where} of TikTok, Reels and Shorts`}`,
                weight: cut ? "stops" : inside(box, LAST_ZONE) ? "taste" : "fix",
                marks: [box],
                ...(right || y === null
                    ? { advice: "Give it a narrower block or a smaller size" }
                    : { repair: moved(group, y) }),
            },
        ];
    });
}

/** Letters that nobody can read on a phone, or that are gone before they are read. */
export function textReadable(evidence: Evidence): Finding[] {
    return evidence.texts.flatMap((text): Finding[] => {
        const { note, box } = text;
        const span = playsOf(evidence, text);
        // A text that begins inside a cut still shows after it.
        const [shown] = playingsOf(evidence.project, note.startUs / 1e6, note.endUs / 1e6);
        const starter: Finding[] =
            shown && isStarterText(note.text)
                ? [
                      {
                          rule: "text-starter",
                          playsSec: (shown.fromSec + shown.toSec) / 2,
                          sees: `"${short(note.text)}" is what a new text starts with, and nobody wrote another one`,
                          weight: "fix",
                          marks: [box],
                          advice: "Write the words, or take the text out",
                      },
                  ]
                : [];

        if (!span) {
            return starter;
        }

        const middle = (span.fromSec + span.toSec) / 2;
        const px = note.size * PHONE_WIDTH;
        const letters = note.text.replace(/\s+/gu, "").length;
        const perSec = letters / (span.toSec - span.fromSec);
        // Spoken words that show with the voice are heard too, so their speed is the speaker's.
        const spoken = (evidence.lines ?? []).some((line) =>
            line.text.toLowerCase().includes(note.text.toLowerCase().trim())
        );
        return [
            ...starter,
            ...(px < PHONE_PX.good
                ? [
                      {
                          rule: "text-small",
                          playsSec: middle,
                          sees: `"${short(note.text)}" is ${Math.round(px)} px high on a phone`,
                          weight: px < PHONE_PX.least ? ("fix" as const) : ("taste" as const),
                          marks: [box],
                          repair: {
                              say: "makes it larger",
                              ops: [{ op: "setText" as const, id: note.id, size: 0.042 }],
                          },
                      },
                  ]
                : []),
            ...(letters > SHORT_TEXT && !spoken && perSec > MOST_LETTERS_PER_SEC
                ? [
                      {
                          rule: "text-too-short",
                          playsSec: middle,
                          sees: `"${short(note.text)}" shows for ${(span.toSec - span.fromSec).toFixed(1)} s, too short to read it`,
                          weight: "fix" as const,
                          marks: [box],
                          advice: `Let it stay for ${(letters / 15).toFixed(1)} s, or write less`,
                      },
                  ]
                : []),
        ];
    });
}

const luminance = (light: number) => {
    const share = light / 255;
    return share <= 0.040_45 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
};
export const contrastOf = (a: number, b: number) =>
    (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

/** A plain white text over something nearly as bright, measured around it in the finished picture. */
export function textContrast(evidence: Evidence): Finding[] {
    return evidence.texts.flatMap((text): Finding[] => {
        const span = text.note.style === "plain" && !text.note.behind ? playsOf(evidence, text) : null;
        const frame = span
            ? evidence.frames.findLast(({ atSec }) => atSec <= (span.fromSec + span.toSec) / 2 && atSec >= span.fromSec)
            : undefined;

        if (!span || !frame) {
            return [];
        }

        const { box } = text;
        const around: number[] = [];
        const pad = 0.012;

        for (
            let row = Math.floor((box.y - pad) * LOOK.height);
            row <= (box.y + box.height + pad) * LOOK.height;
            row++
        ) {
            for (
                let column = Math.floor((box.x - pad) * LOOK.width);
                column <= (box.x + box.width + pad) * LOOK.width;
                column++
            ) {
                const isInside =
                    row > box.y * LOOK.height &&
                    row < (box.y + box.height) * LOOK.height &&
                    column > box.x * LOOK.width &&
                    column < (box.x + box.width) * LOOK.width;

                if (!isInside && row >= 0 && row < LOOK.height && column >= 0 && column < LOOK.width) {
                    around.push(frame.light[row * LOOK.width + column]);
                }
            }
        }

        const behind = around.sort((a, b) => a - b)[around.length >> 1] ?? 0;
        const contrast = contrastOf(250, behind);
        return contrast >= LEAST_CONTRAST
            ? []
            : [
                  {
                      rule: "text-contrast",
                      playsSec: frame.atSec,
                      sees: `"${short(text.note.text)}" is white on a bright picture (contrast ${contrast.toFixed(1)}, 3 is good)`,
                      weight: "fix",
                      marks: [box],
                      repair: {
                          say: "puts a dark plate behind it",
                          ops: [{ op: "setText", id: text.note.id, style: "plate" }],
                      },
                  },
              ];
    });
}
