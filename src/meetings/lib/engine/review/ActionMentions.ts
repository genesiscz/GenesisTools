import { citesPoint, keyWords, type SummaryPoint } from "@genesiscz/utils/transcribe/summary";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

/** A partial mention may help ranking. Only the strongest matching passage(s) for
 * each assigned action warrant a mandatory listen on that basis. Never break ties by order. */
export function actionMentions(transcript: readonly TranscriptEntry[], points: readonly SummaryPoint[]) {
    const matches = new Set<number>();
    const actions = points.filter((point) => point.kind === "action" && point.person && point.keyWords.length >= 2);
    if (!actions.length) {
        return matches;
    }
    const rows = transcript.flatMap((entry, index) =>
        entry.startSec === undefined ? [] : [{ index, words: new Set(keyWords(entry.text)) }]
    );
    for (const point of actions) {
        let best = 0;
        const addresses: number[] = [];
        for (const { index, words } of rows) {
            if (!citesPoint(words, point)) {
                continue;
            }
            const shared = point.keyWords.filter((word) => words.has(word)).length;
            if (shared > best) {
                best = shared;
                addresses.length = 0;
            }
            if (shared === best) {
                addresses.push(index);
            }
        }
        for (const index of addresses) {
            matches.add(index);
        }
    }
    return matches;
}
