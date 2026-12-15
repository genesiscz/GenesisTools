import type { RichProfile } from "./types";

export const teamsProfile: RichProfile = {
    name: "teams",
    description:
        "Microsoft Teams chat: numbers as text, code blocks out of lists and without a language class, headings as bold lines",
    confirmedBy:
        "numbers as text: a paste into Teams on macOS, 2026-12-15 (Teams counted on from the last start number); the code block rewrites are not confirmed yet",
    rewrites: { numbersAsText: true, codeOutOfLists: true, plainCode: true, headingsAsBold: true },
};
