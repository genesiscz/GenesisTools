import { searchMeetings } from "@app/meetings/lib/search";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { BrainSource } from "../types";
import { meetingLink } from "./links";

const LINES = 60;

export const meetingsSource: BrainSource = {
    label: "Meetings",
    reads: "every line of every transcript, with names and terms corrected",
    models: false,
    days: null,
    async find({ terms, since, until }) {
        const result = await searchMeetings(new MeetingStore(), {
            words: terms.map(({ stem }) => stem),
            match: "any",
            limit: LINES,
            ...(since ? { since: since.toISOString() } : {}),
            ...(until ? { until: until.toISOString() } : {}),
        });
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
            scope: `${result.searched} meetings, ${result.total} lines with one of the words`,
        };
    },
};
