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

interface PathOpener {
    label: string;
    opens: readonly PathKind[];
    /** Its link templates on this Mac, the reason it opens nothing here, or null when it draws no link by design. */
    links: (gate: LinkGate, has: CapabilityCheck) => OpenerLinks | { off: string } | null;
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
        links: (gate, has) => {
            const reveal = routerLink({
                preset: "finder",
                action: "reveal",
                data: { target: PATH_MARK },
                gate,
                fallback: () => "",
            });

            if (reveal.link === null) {
                return { off: why(reveal.error) };
            }

            // No app scheme shows a path in Finder: only the router does, and a web page reaches it by the extension.
            return has("browser-extension:installed")
                ? { open: template(reveal.link) }
                : { off: "a Finder link on a web page needs the GenesisTools browser extension" };
        },
    },
    none: { label: "No link", opens: PATH_KINDS, links: () => null },
};

/** Every opener with what it does on this Mac. */
export function pathOpenerFacts(gate: LinkGate = linkGate(), has: CapabilityCheck = hasCapability): PathOpenerFact[] {
    return PATH_OPENER_IDS.map((id) => {
        const opener = PATH_OPENERS[id];
        const links = opener.links(gate, has);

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
    has,
    home = homedir(),
}: {
    chosen?: Partial<Record<PathKind, PathOpenerId>>;
    gate?: LinkGate;
    has?: CapabilityCheck;
    home?: string;
} = {}): PathLinkFacts {
    const defaults = { ...DEFAULT_PATH_OPENERS };

    for (const kind of PATH_KINDS) {
        const id = chosen[kind];

        if (id !== undefined && PATH_OPENERS[id].opens.includes(kind)) {
            defaults[kind] = id;
        }
    }

    return { home, openers: pathOpenerFacts(gate, has), defaults };
}
