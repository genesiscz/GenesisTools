import { sourceTextsIn } from "../source-texts";
import type { DrawnText, Evidence } from "./evidence";
import type { Finding } from "./finding";
import { freeHeight, moved, playsOf, short } from "./text-rules";

const LEAST_SHARE = 0.25;
const LEAST_SEC = 0.8;

const area = ({ width, height }: { width: number; height: number }) => width * height;

/** A text of the clip over a text that the stream shows itself: neither of them can be read. */
export function textOverText(evidence: Evidence): Finding[] {
    const { facts, project, texts } = evidence;
    const found = new Map<string, { text: DrawnText; seconds: number }>();

    if (!facts) {
        return [];
    }

    for (const text of texts) {
        const { note, box } = text;
        const during = { fromSec: note.startUs / 1e6, toSec: note.endUs / 1e6 };
        const hit = note.behind
            ? undefined
            : sourceTextsIn(project, facts, during).find((line) => {
                  const width = Math.min(box.x + box.width, line.box.x + line.box.width) - Math.max(box.x, line.box.x);
                  const height =
                      Math.min(box.y + box.height, line.box.y + line.box.height) - Math.max(box.y, line.box.y);
                  const shared = Math.max(0, width) * Math.max(0, height);
                  return shared / Math.min(area(box), area(line.box)) >= LEAST_SHARE;
              });

        if (hit) {
            const known = found.get(hit.text) ?? { text, seconds: 0 };
            known.seconds += during.toSec - during.fromSec;
            found.set(hit.text, known);
        }
    }

    return [...found].flatMap(([line, { text, seconds }]): Finding[] => {
        const span = playsOf(evidence, text);

        if (!span || seconds < LEAST_SEC) {
            return [];
        }

        const during = { fromSec: text.note.startUs / 1e6, toSec: text.note.endUs / 1e6 };
        const others = sourceTextsIn(project, facts, during).map((item) => item.box);
        const y = freeHeight(evidence, [text], span, others);
        return [
            {
                rule: "text-over-text",
                playsSec: (span.fromSec + span.toSec) / 2,
                sees: `"${short(text.note.text)}" lies over a text of the stream, "${short(line)}", for ${Math.round(seconds)} s`,
                weight: "fix",
                marks: [text.box],
                ...(y === null
                    ? { advice: "Make it smaller or shorter, or write it at another second" }
                    : { repair: moved([text], y) }),
            },
        ];
    });
}
