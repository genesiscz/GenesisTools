import type { RichProfile } from "./types";

export const htmlProfile: RichProfile = {
    name: "html",
    description: "Standard HTML, for apps that keep pasted HTML as it is (Google Docs, Confluence, a browser editor)",
    rewrites: { numbersAsText: false, codeOutOfLists: false, plainCode: false, headingsAsBold: false },
};
