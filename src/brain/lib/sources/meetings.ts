import { searchMeetings } from "@app/meetings/lib/search";
import { formatCount } from "@genesiscz/utils/format";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { heldTerms } from "@genesiscz/utils/text/question-terms";
import type { BrainSource } from "../types";
import { meetingLink } from "./links";

const LINES = 60;

export const meetingsSource: BrainSource = {
    label: "Meetings",
    reads: "every line of every transcript, with names and terms corrected",
    models: false,
    days: null,
    async find({ terms, since, until }) {
        const result = await searchMeetings(
            new MeetingStore(),
            {
                words: terms.map(({ find }) => find),
                match: "any",
                limit: LINES,
                ...(since ? { since: since.toISOString() } : {}),
                ...(until ? { until: until.toISOString() } : {}),
            },
            // The word rule before the cap of lines: "cen" inside "Scéna" takes no place of "cena".
            { wordsIn: (line) => heldTerms(line, terms).length }
        );
        return {
            passages: result.hits.map((hit) => ({
                title: hit.title,
                text: hit.text,
                by: hit.speaker,
                at: hit.start,
                project: hit.project ?? null,
                url: hit.at === undefined ? null : meetingLink(hit.meeting, hit.at),
                command: hit.play ?? null,
            })),
            scope: `${formatCount(result.searched, "meeting")}, ${formatCount(result.total, "line")} with one of the words`,
        };
    },
};
