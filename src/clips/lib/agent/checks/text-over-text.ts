import type { Box } from "../../facts";
import { coveredSec, type PlayedRange, playingsOf } from "../clock";
import { sourceTextsIn } from "../source-texts";
import type { DrawnText, Evidence } from "./evidence";
import type { Finding } from "./finding";
import { freeHeight, moved, playsOf, short } from "./text-rules";

const LEAST_SHARE = 0.25;
const LEAST_SEC = 0.8;
/** Two texts whose heights differ by less stand at one place. */
const SAME_PLACE = 0.02;

const area = ({ width, height }: { width: number; height: number }) => width * height;

/** A text of the clip over a text that the stream shows itself: neither of them can be read. */
export function textOverText(evidence: Evidence): Finding[] {
    const { facts, project, texts } = evidence;
    /** `plays`: the stretches of the result in which one of the texts and the line of the stream show together. */
    const found = new Map<string, { texts: DrawnText[]; plays: PlayedRange[] }>();

    if (!facts) {
        return [];
    }

    for (const text of texts) {
        const { note, box } = text;
        const during = { fromSec: note.startUs / 1e6, toSec: note.endUs / 1e6 };
        const under = note.behind
            ? []
            : sourceTextsIn(project, facts, during).filter((line) => {
                  const width = Math.min(box.x + box.width, line.box.x + line.box.width) - Math.max(box.x, line.box.x);
                  const height =
                      Math.min(box.y + box.height, line.box.y + line.box.height) - Math.max(box.y, line.box.y);
                  const shared = Math.max(0, width) * Math.max(0, height);
                  return shared / Math.min(area(box), area(line.box)) >= LEAST_SHARE;
              });
        const [hit] = under;

        if (hit) {
            const known = found.get(hit.text) ?? { texts: [], plays: [] };
            known.texts.push(text);

            for (const line of under.filter((item) => item.text === hit.text)) {
                const from = Math.max(during.fromSec, line.fromSec);
                known.plays.push(...playingsOf(project, from, Math.min(during.toSec, line.toSec)));
            }

            found.set(hit.text, known);
        }
    }

    // Where the earlier repairs put their texts, so that two that show at once are not moved onto each other.
    const placed: Array<{ box: Box; note: DrawnText["note"] }> = [];

    return [...found].flatMap(([line, { texts: over, plays }]): Finding[] => {
        const seconds = coveredSec(plays);

        if (seconds < LEAST_SEC) {
            return [];
        }

        return takingTurns(over).flatMap((group): Finding[] => {
            const shown = group.flatMap((text) => playsOf(evidence, text) ?? []);

            if (shown.length === 0) {
                return [];
            }

            const [first] = group;
            const span = { fromSec: shown[0].fromSec, toSec: shown[shown.length - 1].toSec };
            const others = group.flatMap(({ note }) =>
                sourceTextsIn(project, facts, { fromSec: note.startUs / 1e6, toSec: note.endUs / 1e6 }).map(
                    (item) => item.box
                )
            );
            const moving = placed.filter(({ note }) => group.some((text) => atOnce(text.note, note)));
            const y = freeHeight(evidence, group, span, [...others, ...moving.map(({ box }) => box)]);

            if (y !== null) {
                placed.push(...group.map(({ box, note }) => ({ box: { ...box, y: y - box.height / 2 }, note })));
            }

            const more = group.length > 1 ? ` and ${group.length - 1} more after it` : "";
            return [
                {
                    rule: "text-over-text",
                    playsSec: (span.fromSec + span.toSec) / 2,
                    sees: `"${short(first.note.text)}"${more} lies over a text of the stream, "${short(line)}", for ${Math.round(seconds)} s`,
                    weight: "fix",
                    marks: [first.box],
                    ...(y === null
                        ? { advice: "Make it smaller or shorter, or write it at another second" }
                        : { repair: moved(group, y) }),
                },
            ];
        });
    });
}

const atOnce = (a: DrawnText["note"], b: DrawnText["note"]) => a.startUs < b.endUs && a.endUs > b.startUs;

/** Texts that follow one another at one height can move as one; the others each get a place of their own. */
function takingTurns(texts: readonly DrawnText[]): DrawnText[][] {
    const groups: DrawnText[][] = [];

    for (const text of [...texts].sort((a, b) => a.note.startUs - b.note.startUs)) {
        const group = groups.find((items) =>
            items.every((other) => Math.abs(other.note.y - text.note.y) < SAME_PLACE && !atOnce(other.note, text.note))
        );

        if (group) {
            group.push(text);
        } else {
            groups.push([text]);
        }
    }

    return groups;
}
