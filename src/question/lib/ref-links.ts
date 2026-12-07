import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type LinkGate, linkGate } from "@genesiscz/utils/browser-router/link-gate";
import { routerLink, schemeLink } from "@genesiscz/utils/browser-router/router-link";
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
}

type RefTarget = Pick<ShownRef, "link" | "path" | "line">;
type Resolver = (value: string, context: RefContext, deps: Required<RefTargetDeps>) => RefTarget | null;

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

/**
 * A commit opens the hub: in the project the ref names ("GenesisClaude 8ff577fc61", "app@8ff577f"), else in the
 * checkout the entry was recorded in. The hub finds a named project among its checkouts (`HubCommitLookup`).
 */
function commitTarget(value: string, context: RefContext, deps: Required<RefTargetDeps>): RefTarget | null {
    const words = value.trim().split(/\s+/);
    let sha: string | undefined;
    let project: string | undefined;

    for (const word of words) {
        const joined = PROJECT_AT_SHA.exec(word);

        if (!sha && joined) {
            project = joined[1];
            sha = joined[2];
        } else if (!sha && COMMIT_SPEC.test(word)) {
            sha = word;
        } else if (!project && PROJECT_NAME.test(word) && !COMMIT_SPEC.test(word)) {
            project = word;
        }
    }

    const repo = project ?? context.repoRoot ?? context.cwd;

    if (!sha || !repo) {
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
function fileTarget(value: string, context: RefContext, deps: Required<RefTargetDeps>): RefTarget | null {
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
    return line && line > 0 ? { path: found, line } : { path: found };
}

/** One resolver per ref kind the schema allows; a new kind fails the type check here until it has one. */
const REF_TARGETS: Record<QaRef["type"], Resolver> = {
    commit: commitTarget,
    file: fileTarget,
    plan: fileTarget,
    url: (value) => urlTarget(value),
};

function isRefType(type: string): type is QaRef["type"] {
    return Object.hasOwn(REF_TARGETS, type);
}

/**
 * The refs a card lists, each with its target when one is found. A ref without a string value (old rows hold a few)
 * is left out: it has nothing to show.
 */
export function shownRefs(
    refs: ReadonlyArray<{ type?: unknown; value?: unknown }> | null | undefined,
    context: RefContext,
    deps: RefTargetDeps = {}
): ShownRef[] {
    let gate: LinkGate | undefined;
    const resolved: Required<RefTargetDeps> = {
        exists: deps.exists ?? existsSync,
        gate: () => {
            gate ??= (deps.gate ?? linkGate)();
            return gate;
        },
    };
    const shown: ShownRef[] = [];

    for (const ref of refs ?? []) {
        if (typeof ref?.value !== "string" || !ref.value.trim()) {
            continue;
        }

        const type = typeof ref.type === "string" ? ref.type : "";
        const target = isRefType(type) ? REF_TARGETS[type](ref.value, context, resolved) : null;
        shown.push({ type, value: ref.value, ...(target ?? {}) });
    }

    return shown;
}
