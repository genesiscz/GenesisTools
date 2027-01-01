import { routerLink } from "@genesiscz/utils/browser-router/router-link";

/** Links that open a place on this Mac; null when a click would open nothing here. */
export const noteLink = (path: string, line: number) =>
    routerLink({
        preset: "genesis-md",
        action: "open",
        data: { path, ...(line > 1 ? { range: String(line) } : {}) },
        render: ({ link }) => link,
        // A note has no command that shows it, so without the app the editor's link is the only way to it.
        fallback: () => `cursor://file${encodeURI(path)}${line > 1 ? `:${line}` : ""}`,
    }).result;

export const meetingLink = (meeting: string, at: string) =>
    routerLink({
        preset: "meetings-play",
        action: "play",
        data: { meeting, at },
        render: ({ link }) => link,
        fallback: () => null,
    }).result;

export const mailLink = (rowid: number) =>
    routerLink({
        preset: "mail",
        action: "show",
        data: { rowid },
        render: ({ link }) => link,
        fallback: () => null,
    }).result;
