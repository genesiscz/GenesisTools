/**
 * The apps that open a path of this Mac from a link on a web page, as one table: each says which kinds of path it
 * opens, and the link it takes here or why it opens nothing. A click on a web page reaches an app by the app's own
 * scheme. The router's https link reaches it only through the browser extension, so the scheme goes first and an
 * opener that only the router serves (Finder) says when the extension is missing.
 */
import { homedir } from "node:os";
import {
    DEFAULT_PATH_OPENERS,
    PATH_KINDS,
    PATH_OPENER_IDS,
    type PathKind,
    type PathLinkFacts,
    type PathOpenerFact,
    type PathOpenerId,
} from "@genesiscz/utils/app-links/path-links";
import { APP_LINKS } from "@genesiscz/utils/app-links/targets";
import { linkState, readProbeFacts } from "@genesiscz/utils/genesis-tools/probe";
import { type CapabilityCheck, hasCapability } from "./capabilities";
import { type LinkGate, linkGate } from "./link-gate";
import { type LinkError, routerLink } from "./router-link";

/** Stand-ins for the path and the line while the router builds a link; a template names them `{path}` and `{line}`. */
const PATH_MARK = "/__path__";
const LINE_MARK = "__line__";

interface OpenerLinks {
    open: string;
    openAtLine?: string;
}

/** What an opener asks about this Mac beside the router's gate. */
export interface OpenerChecks {
    has: CapabilityCheck;
    /** Whether the router's own config routes this link: a Mac can route a link by a route of its own, with its preset off. */
    routes: (url: string) => boolean;
}

interface PathOpener {
    label: string;
    opens: readonly PathKind[];
    /** Its link templates on this Mac, the reason it opens nothing here, or null when it draws no link by design. */
    links: (gate: LinkGate, checks: OpenerChecks) => OpenerLinks | { off: string } | null;
}

function template(link: string): string {
    return link.replace(PATH_MARK, "{path}").replace(LINE_MARK, "{line}");
}

function why(error: LinkError | undefined): string {
    return error === undefined ? "no link opens it on this Mac" : `${error.message} (${error.reason})`;
}

/** An editor with a `<scheme>://file/<path>:<line>` link. It opens a folder as a project too. */
function editor(label: string, scheme: string): PathOpener {
    return {
        label,
        opens: ["note", "code", "folder"],
        links: () => ({ open: `${scheme}://file{path}`, openAtLine: `${scheme}://file{path}:{line}` }),
    };
}

export const PATH_OPENERS: Record<PathOpenerId, PathOpener> = {
    "genesis-md": {
        label: "Genesis Markdown",
        opens: ["note", "code"],
        links: (gate) => {
            const link = (line: boolean) =>
                routerLink({
                    preset: "genesis-md",
                    action: "open",
                    data: { path: PATH_MARK, ...(line ? { range: LINE_MARK } : {}) },
                    via: ["scheme", "router"],
                    gate,
                    fallback: () => "",
                });
            const open = link(false);

            if (open.link === null) {
                return { off: why(open.error) };
            }

            const atLine = link(true).link;
            return { open: template(open.link), ...(atLine !== null ? { openAtLine: template(atLine) } : {}) };
        },
    },
    cursor: editor("Cursor", "cursor"),
    vscode: editor("VS Code", "vscode"),
    zed: editor("Zed", "zed"),
    finder: {
        label: "Finder",
        opens: PATH_KINDS,
        links: (gate, checks) => {
            const reveal = routerLink({
                preset: "finder",
                action: "reveal",
                data: { target: PATH_MARK },
                gate,
                fallback: () => "",
            });
            // The preset can be off while a route of the Mac's own config serves the same link; the config decides.
            const own =
                gate.linkHost === null
                    ? null
                    : `https://${gate.linkHost}/${APP_LINKS.finder.reveal.path({ target: PATH_MARK })}`;
            const link = reveal.link ?? (own !== null && checks.routes(own) ? own : null);

            if (link === null) {
                return { off: why(reveal.error) };
            }

            // No app scheme shows a path in Finder: only the router does, and a web page reaches it by the extension.
            return checks.has("browser-extension:installed")
                ? { open: template(link) }
                : { off: "a Finder link on a web page needs the GenesisTools browser extension" };
        },
    },
    none: { label: "No link", opens: PATH_KINDS, links: () => null },
};

/** The checks of this Mac itself. The router's config is read once, at the first link that asks. */
function machineChecks(): OpenerChecks {
    let facts: ReturnType<typeof readProbeFacts> | undefined;

    return {
        has: hasCapability,
        routes: (url) => {
            facts ??= readProbeFacts();
            return linkState(url, facts).opens;
        },
    };
}

/** Every opener with what it does on this Mac. */
export function pathOpenerFacts(gate: LinkGate = linkGate(), checks: OpenerChecks = machineChecks()): PathOpenerFact[] {
    return PATH_OPENER_IDS.map((id) => {
        const opener = PATH_OPENERS[id];
        const links = opener.links(gate, checks);

        return {
            id,
            label: opener.label,
            opens: [...opener.opens],
            ...(links === null ? {} : "off" in links ? { off: links.off } : links),
        };
    });
}

/**
 * What a web page builds its path links from: the openers of this Mac, and the opener of each kind of path, which is
 * the chosen one (the machine file) where it names an opener of that kind, else the built-in one.
 */
export function pathLinkFacts({
    chosen = {},
    gate,
    checks,
    home = homedir(),
}: {
    chosen?: Partial<Record<PathKind, PathOpenerId>>;
    gate?: LinkGate;
    checks?: OpenerChecks;
    home?: string;
} = {}): PathLinkFacts {
    const defaults = { ...DEFAULT_PATH_OPENERS };

    for (const kind of PATH_KINDS) {
        const id = chosen[kind];

        if (id !== undefined && PATH_OPENERS[id].opens.includes(kind)) {
            defaults[kind] = id;
        }
    }

    return { home, openers: pathOpenerFacts(gate, checks), defaults };
}
