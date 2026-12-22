import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { configuredCheckouts, loadConfigSync } from "@app/browser-extension/lib/config";
import { type LinkGate, linkGate } from "@genesiscz/utils/browser-router/link-gate";
import { routerLink, schemeLink } from "@genesiscz/utils/browser-router/router-link";
import { logger } from "@genesiscz/utils/logger";
import { expandTilde } from "@genesiscz/utils/paths";
import type { QaRef } from "./types";

/**
 * Where a click on an answer's ref takes the reader (the widget's card lists them under its buttons). Each ref kind
 * the schema allows (`QaRef["type"]`) has one resolver in `REF_TARGETS`; a ref none can resolve stays plain text,
 * because a link-styled line that opens nothing reads as broken (Martin, 2026-12-07: "GenesisClaude 8ff577fc61" was
 * text, and a commit should open the hub).
 */

/** A ref as a card shows it: the value as the agent wrote it, plus the target the code found for it. */
export interface ShownRef {
    type: string;
    value: string;
    /** An http(s) page, or the hub at a commit (the `genesis-hub` link `tools hub link` prints). */
    link?: string;
    /** A file or a plan found on this Mac, absolute: the app's path label opens it (Genesis Markdown or Cursor). */
    path?: string;
    /** The line a `path:line` or `path#L12` ref names. */
    line?: number;
}

/** Where the entry was recorded: a relative path and a bare commit belong to this checkout. */
export interface RefContext {
    repoRoot?: string | null;
    cwd?: string | null;
}

export interface RefTargetDeps {
    exists?: (path: string) => boolean;
    /** The router facts (default `linkGate()`); read once per call of `shownRefs`, and only when a commit needs a link. */
    gate?: () => LinkGate;
    /**
     * The folder names, lower case, of the projects the hub opens a named commit in: the main checkouts under its repo
     * roots (default `hubProjectNames()`). Read once per call of `shownRefs`, and only for a word before a sha.
     */
    projects?: () => ReadonlySet<string>;
}

type RefTarget = Pick<ShownRef, "link" | "path" | "line">;

/** One ref's value, where its entry was recorded, and what the lookup reads. */
interface RefLookup {
    value: string;
    context: RefContext;
    deps: Required<RefTargetDeps>;
}

type Resolver = (lookup: RefLookup) => RefTarget | null;

/** A sha of 7 to 40 hex characters, or a run `<from>..<to>`, as the hub's `commit=` reads it. */
const COMMIT_SPEC = /^[0-9a-f]{7,40}(?:\.\.[0-9a-f]{7,40})?$/i;
/** `project@sha` or `owner/repo:sha` in one word. */
const PROJECT_AT_SHA = /^([\w.-]+(?:\/[\w.-]+)*)[@:]([0-9a-f]{7,40})$/i;
/** A project name written beside the sha: one folder or web path segment, no path below it. */
const PROJECT_NAME = /^[A-Za-z][\w.-]*$/;
/** A URL with a scheme and `//` (https://…, cursor://…): a page, never a file path. */
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;
/** `file.ts:12`, `file.ts:12:4` or `file.md#L12` (`#L12-L30` keeps its first line). */
const PATH_LINE = /^(.+?)(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?\d+)?)$/;

/** How long the hub's project names stay as read: a new checkout is found by name at most this much later. */
const PROJECT_NAMES_MAX_AGE_MS = 60_000;

/** `read`'s answer, read again only when the kept one is `maxAgeMs` old. */
export function keptFor<T>({
    maxAgeMs,
    read,
    now = () => performance.now(),
}: {
    maxAgeMs: number;
    read: () => T;
    now?: () => number;
}): () => T {
    let kept: { at: number; value: T } | undefined;
    return () => {
        const at = now();

        if (!kept || at - kept.at >= maxAgeMs) {
            kept = { at, value: read() };
        }

        return kept.value;
    };
}

/**
 * The folder names, lower case, of the main checkouts under the hub's repo roots (the browser extension's config, which
 * `tools hub pr projects` scans too). None when the config cannot be read: a word beside a sha then names no project.
 */
function readHubProjectNames(): ReadonlySet<string> {
    try {
        const mains = configuredCheckouts(loadConfigSync()).filter((checkout) => checkout.isMain);
        return new Set(mains.map((checkout) => basename(checkout.root).toLowerCase()));
    } catch (error) {
        logger.debug({ error }, "The hub's repo roots could not be read; a word beside a commit names no project");
        return new Set();
    }
}

/**
 * Kept for a minute: one read opens the git files of every checkout (about 200), and the widget asks once per card of
 * every snapshot (353,253 scans and 2.6 GB of day log on 2026-12-20).
 */
const hubProjectNames = keptFor({ maxAgeMs: PROJECT_NAMES_MAX_AGE_MS, read: readHubProjectNames });

/**
 * A commit opens the hub: in the project the ref names ("GenesisClaude 8ff577fc61", "app@8ff577f"), else in the
 * checkout the entry was recorded in. The hub finds a named project among its checkouts (`HubCommitLookup`), so a bare
 * word names the project only when it stands before the sha and one of those checkouts has its name: in
 * "merge 8ff577fc61" and "8ff577fc61 fixes" the word is prose, and the commit opens in the recorded checkout.
 */
function commitTarget({ value, context, deps }: RefLookup): RefTarget | null {
    let sha: string | undefined;
    let project: string | undefined;
    const before: string[] = [];

    for (const word of value.trim().split(/\s+/)) {
        const joined = PROJECT_AT_SHA.exec(word);

        if (joined) {
            project = joined[1];
            sha = joined[2];
            break;
        }

        if (COMMIT_SPEC.test(word)) {
            sha = word;
            break;
        }

        if (PROJECT_NAME.test(word)) {
            before.push(word);
        }
    }

    if (!sha) {
        return null;
    }

    const named = project ?? before.find((word) => deps.projects().has(word.toLowerCase()));
    const repo = named ?? context.repoRoot ?? context.cwd;

    if (!repo) {
        return null;
    }

    const data = { repo, commit: sha.toLowerCase() };
    // The widget runs inside GenesisTools.app, so its own scheme opens where the router does not serve /hub.
    const link = routerLink({
        preset: "genesis-hub",
        action: "open",
        data,
        gate: deps.gate(),
        fallback: () => schemeLink({ preset: "genesis-hub", action: "open", data }),
    }).result;
    return { link };
}

/** A web page: an http(s) URL as written. Anything else ("tools task --readme") is text. */
function urlTarget(value: string): RefTarget | null {
    const text = value.trim();

    if (!URL.canParse(text)) {
        return null;
    }

    const protocol = new URL(text).protocol;
    return protocol === "https:" || protocol === "http:" ? { link: text } : null;
}

/**
 * A file or a plan on this Mac: absolute, under `~`, or relative to the entry's checkout or folder. A file that is not
 * there opens nothing, so it stays text.
 */
function fileTarget({ value, context, deps }: RefLookup): RefTarget | null {
    const text = value.trim();

    if (!text || URL_LIKE.test(text)) {
        return null;
    }

    const parsed = PATH_LINE.exec(text);
    const lineText = parsed ? (parsed[2] ?? parsed[3]) : undefined;
    const expanded = expandTilde(parsed ? parsed[1] : text);
    const bases = isAbsolute(expanded)
        ? [""]
        : [context.repoRoot, context.cwd].filter((base): base is string => !!base);
    const found = bases.map((base) => (base ? join(base, expanded) : expanded)).find((path) => deps.exists(path));

    if (!found) {
        return null;
    }

    const line = lineText ? Number(lineText) : undefined;
    return line !== undefined && Number.isSafeInteger(line) && line > 0 ? { path: found, line } : { path: found };
}

/** One resolver per ref kind the schema allows; a new kind fails the type check here until it has one. */
const REF_TARGETS: Record<QaRef["type"], Resolver> = {
    commit: commitTarget,
    file: fileTarget,
    plan: fileTarget,
    url: ({ value }) => urlTarget(value),
};

function isRefType(type: string): type is QaRef["type"] {
    return Object.hasOwn(REF_TARGETS, type);
}

/**
 * The refs a card lists, each with its target when one is found. A ref without a string value (old rows hold a few)
 * is left out: it has nothing to show.
 */
export function shownRefs({
    refs,
    context,
    deps = {},
}: {
    refs: ReadonlyArray<{ type?: unknown; value?: unknown }> | null | undefined;
    context: RefContext;
    deps?: RefTargetDeps;
}): ShownRef[] {
    let gate: LinkGate | undefined;
    let projects: ReadonlySet<string> | undefined;
    const resolved: Required<RefTargetDeps> = {
        exists: deps.exists ?? existsSync,
        gate: () => {
            gate ??= (deps.gate ?? linkGate)();
            return gate;
        },
        projects: () => {
            projects ??= (deps.projects ?? hubProjectNames)();
            return projects;
        },
    };
    const shown: ShownRef[] = [];

    for (const ref of refs ?? []) {
        if (typeof ref?.value !== "string" || !ref.value.trim()) {
            continue;
        }

        const type = typeof ref.type === "string" ? ref.type : "";
        const target = isRefType(type) ? REF_TARGETS[type]({ value: ref.value, context, deps: resolved }) : null;
        shown.push({ type, value: ref.value, ...(target ?? {}) });
    }

    return shown;
}
