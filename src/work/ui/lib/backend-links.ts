/**
 * A link whose target comes from stored data (a text, an attachment, a pointer, a field): what it points at, and the
 * link that opens it here. A web address opens as it is, and a route of the dashboard stays in the dashboard. A path
 * of this Mac opens in the app its kind takes: the person's own choice in the settings, else the server's (this Mac's
 * file, else the built-in one). This file decides for every such link, so they all change together.
 */
import type { PathLinkChoice } from "@app/work/ui/lib/settings";
import {
    absolutePath,
    isAbsolutePath,
    openerLink,
    PATH_KINDS,
    type PathKind,
    type PathLinkFacts,
    type PathOpenerFact,
    pathKind,
    pathTarget,
} from "@genesiscz/utils/app-links/path-links";

/** A person's own choice of opener per kind of path; "default" takes the server's. */
export type PathChoices = Record<PathKind, PathLinkChoice>;

/** The first segment of each route of the dashboard: a stored target that starts with one stays a link inside it. */
const APP_ROUTES = new Set([
    "",
    "item",
    "p",
    "settings",
    "all",
    "me",
    "activity",
    "workers",
    "search",
    "calendar",
    "workload",
    "charts",
    "ai",
    "tags",
    "api",
]);

export type BackendTarget =
    | { kind: "web"; href: string }
    | { kind: "app"; href: string }
    | { kind: "path"; path: string; line?: number }
    | { kind: "none" };

/** A written path that starts at no known place ("src/a.ts", "a.ts") reads as a path only when it has a folder or an extension. */
function namesFile(path: string): boolean {
    return /[/\\]/.test(path) || /\.[a-z0-9]{1,8}$/i.test(path);
}

/**
 * What a stored target points at. A path that starts at no known place ("src/a.ts:3") counts only with `relative`,
 * where the caller knows the text names a file (a link of a text, the Where of an item): a bare word is no path.
 */
export function backendTarget(raw: string, options: { relative?: boolean } = {}): BackendTarget {
    const text = raw.trim();

    if (text === "") {
        return { kind: "none" };
    }

    if (/^(?:https?:\/\/|mailto:|\/\/)/i.test(text)) {
        return { kind: "web", href: text };
    }

    if (text.startsWith("#") || (text.startsWith("/") && APP_ROUTES.has(text.slice(1).split(/[/?#]/)[0] ?? ""))) {
        return { kind: "app", href: text };
    }

    const target = pathTarget(text);

    if (target === null) {
        return { kind: "none" };
    }

    const placed = isAbsolutePath(target.path) || target.path === "~" || target.path.startsWith("~/");

    if (!placed && (options.relative !== true || !namesFile(target.path))) {
        return { kind: "none" };
    }

    return { kind: "path", ...target };
}

/**
 * The opener of each kind of path after every layer: the person's own choice, else the server's. A choice that cannot
 * open the kind (a setting written by hand), or that is off on this Mac (its app is not installed), gives way to the
 * server's, so the link still opens; the settings row says the choice is off.
 */
export function chosenOpeners(facts: PathLinkFacts, own: PathChoices): Record<PathKind, PathOpenerFact | undefined> {
    const byId = new Map(facts.openers.map((opener) => [opener.id, opener]));
    const pick = (kind: PathKind): PathOpenerFact | undefined => {
        const choice = own[kind];
        const mine = choice === "default" ? undefined : byId.get(choice);
        return mine?.opens.includes(kind) && mine.off === undefined ? mine : byId.get(facts.defaults[kind]);
    };

    return { note: pick("note"), code: pick("code"), folder: pick("folder"), file: pick("file") };
}

export const PATH_KIND_WORDS: Record<PathKind, string> = {
    note: "notes",
    code: "source files",
    folder: "folders",
    file: "other files",
};

export interface PathLinkView {
    /** The whole path, or the written one when the place it starts at is not known. */
    path: string;
    line?: number;
    kind: PathKind;
    /** The link that opens it. Absent when nothing opens it here. */
    href?: string;
    /** The app that opens it, or why nothing does, in words for a tooltip. */
    note: string;
}

export interface PathLinkContext {
    /** What the server said about this Mac's openers. Absent until it answered. */
    facts?: PathLinkFacts;
    /** Why the read of the openers failed; absent while it reads and once it answered. */
    failed?: string;
    own: PathChoices;
    /** The checkout a path with no start is in: the item's own. */
    root?: string;
}

/** How one path of stored data shows: the link that opens it under the chosen opener, or why it has none. */
export function pathLinkView(target: { path: string; line?: number }, context: PathLinkContext): PathLinkView {
    const { facts } = context;
    const line = target.line === undefined ? {} : { line: target.line };
    const whole = absolutePath(target.path, { home: facts?.home, root: context.root });
    const kind = pathKind(whole ?? target.path);

    if (facts === undefined) {
        const note =
            context.failed === undefined
                ? "The apps that open a path on this Mac are not read yet."
                : `No link: the apps that open a path on this Mac could not be read (${context.failed}).`;
        return { path: target.path, ...line, kind, note };
    }

    if (whole === null) {
        return {
            path: target.path,
            ...line,
            kind,
            note: "No link: the path starts at a checkout that this item does not name.",
        };
    }

    const opener = chosenOpeners(facts, context.own)[kind];
    const href = opener === undefined ? null : openerLink(opener, whole, target.line);

    if (opener === undefined || opener.id === "none") {
        return {
            path: whole,
            ...line,
            kind,
            note: `No link: links to ${PATH_KIND_WORDS[kind]} are off in the settings.`,
        };
    }

    if (href === null) {
        return {
            path: whole,
            ...line,
            kind,
            note: `No link: ${opener.label} opens nothing here${opener.off === undefined ? "" : `: ${opener.off}`}.`,
        };
    }

    return { path: whole, ...line, kind, href, note: `Opens in ${opener.label}` };
}

/** The kinds in the order the settings list them. */
export const PATH_KIND_ORDER = PATH_KINDS;
