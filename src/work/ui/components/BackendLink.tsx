/**
 * BackendLink: the one component for a link whose target comes from stored data (a text, an attachment, a pointer, a
 * field of an item). It asks `lib/backend-links` what the target is and which link opens it here, so the choice of
 * app (Genesis Markdown, an editor, Finder) is made in one place: the server's default, then the person's setting.
 * `BackendMarkdown` draws a stored markdown text and sends its links through the same rule.
 */
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { backendTarget, type PathLinkContext, type PathLinkView, pathLinkView } from "@app/work/ui/lib/backend-links";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { useQuery } from "@tanstack/react-query";
import { Markdown, type MarkdownProps } from "@ui/components/markdown";
import { Tooltip } from "@ui/vitrinka/atoms/tooltip";
import { createContext, type ReactNode, type RefObject, useContext, useLayoutEffect, useMemo, useRef } from "react";

/** Outside the "work" keys on purpose: a change of an item says nothing about this Mac's apps, so it reads them again only when stale. */
export const OPENERS_KEY = ["work-machine", "openers"] as const;

interface LinkScope {
    /** The checkout of the item on screen: a path with no start ("src/a.ts:3") is in it. */
    root?: string;
    project?: string;
}

const LinkScopeContext = createContext<LinkScope>({});

/** The item whose stored links draw inside: its checkout and its project reach every BackendLink without a prop. */
export function BackendLinkScope({ root, project, children }: LinkScope & { children: ReactNode }) {
    const scope = useMemo(() => ({ root, project }), [root, project]);
    return <LinkScopeContext.Provider value={scope}>{children}</LinkScopeContext.Provider>;
}

/** What a path link is built from here: this Mac's openers, the person's choices, and the checkout of the item on screen. */
export function usePathLinks(): PathLinkContext {
    const scope = useContext(LinkScopeContext);
    const read = useQuery({
        queryKey: OPENERS_KEY,
        queryFn: async () => unwrapWork("openers", await callWork("openers", {})),
        staleTime: 10 * 60_000,
    });
    const [settings] = useWorkSettings(scope.project);
    const facts = read.data;
    const own = settings.links.paths;
    const root = scope.root ?? (scope.project === undefined ? undefined : facts?.roots[scope.project]);
    const failed = read.isError ? (read.error?.message ?? "the read failed") : undefined;

    return useMemo(() => ({ facts, own, root, failed }), [facts, own, root, failed]);
}

/** A web link opens beside the dashboard; an app's own scheme (cursor://) opens the app and needs no tab. */
function opensTab(href: string): boolean {
    return /^https?:\/\//i.test(href);
}

function tipWords(view: PathLinkView): string {
    return `${view.note}\n${view.path}${view.line === undefined ? "" : `:${view.line}`}`;
}

export interface BackendLinkProps {
    /** The target as it is stored: a web address, a route of the dashboard, or a path with or without a line. */
    target: string;
    /** True where the text names a file for sure, so a path with no start ("src/a.ts:3") is one. */
    relative?: boolean;
    className?: string;
    /** The tooltip of a web address, or of a target that is no link (a bare word, a commit). A path says its opener. */
    title?: string;
    /** The name of a link that shows a mark and no words. */
    label?: string;
    /** What the link shows. Default: the target as written. */
    children?: ReactNode;
}

export function BackendLink({ target, relative = false, className, title, label, children }: BackendLinkProps) {
    const context = usePathLinks();
    const parsed = backendTarget(target, { relative });
    const shown = children ?? target;

    if (parsed.kind === "web") {
        return (
            <a
                href={parsed.href}
                target="_blank"
                rel="noreferrer noopener"
                className={className}
                title={title}
                data-backend-link="web"
            >
                {shown}
            </a>
        );
    }

    if (parsed.kind === "app") {
        return (
            <a href={parsed.href} className={className} data-backend-link="app">
                {shown}
            </a>
        );
    }

    if (parsed.kind === "none") {
        return (
            <span className={className} title={title}>
                {shown}
            </span>
        );
    }

    const view = pathLinkView(parsed, context);
    const tip = <span className="block max-w-[min(36rem,80vw)] whitespace-pre-line break-all">{tipWords(view)}</span>;

    return (
        <Tooltip label={tip}>
            {view.href === undefined ? (
                <span className={className} aria-label={label} data-backend-link="off" data-path-kind={view.kind}>
                    {shown}
                </span>
            ) : (
                <a
                    href={view.href}
                    {...(opensTab(view.href) ? { target: "_blank", rel: "noreferrer noopener" } : {})}
                    className={className}
                    aria-label={label}
                    data-backend-link="path"
                    data-path-kind={view.kind}
                >
                    {shown}
                </a>
            )}
        </Tooltip>
    );
}

function decoded(href: string): string {
    try {
        return decodeURIComponent(href);
    } catch {
        // Not a valid encoding: the author wrote a "%" of their own, so the text is the path.
        return href;
    }
}

/**
 * Sends the links of a drawn markdown text through the rule of BackendLink. The shared markdown writes every link as
 * an address under the dashboard, so a link to a path ("/Users/…/Note.md#L70") opened a page that does not exist.
 * Here such a link takes the link of its opener, or loses its address and says why in its tooltip.
 */
export function useBackendAnchors(box: RefObject<HTMLElement | null>, text: string): void {
    const context = usePathLinks();

    useLayoutEffect(() => {
        const anchors = box.current?.querySelectorAll<HTMLAnchorElement>("a[href], a[data-backend-target]") ?? [];

        for (const anchor of Array.from(anchors)) {
            // The written target is kept, so a later pass (the openers arrived, a setting changed) starts from it again.
            const written = anchor.dataset.backendTarget ?? anchor.getAttribute("href") ?? "";
            const parsed = backendTarget(decoded(written), { relative: true });

            if (parsed.kind !== "path") {
                continue;
            }

            const view = pathLinkView(parsed, context);
            anchor.dataset.backendTarget = written;
            anchor.dataset.backendLink = view.href === undefined ? "off" : "path";
            anchor.title = tipWords(view);

            if (view.href === undefined) {
                anchor.removeAttribute("href");
                anchor.removeAttribute("target");
                anchor.removeAttribute("rel");
                continue;
            }

            anchor.setAttribute("href", view.href);

            if (opensTab(view.href)) {
                anchor.setAttribute("target", "_blank");
                anchor.setAttribute("rel", "noreferrer noopener");
            } else {
                anchor.removeAttribute("target");
                anchor.removeAttribute("rel");
            }
        }
    }, [box, text, context]);
}

/** A stored markdown text whose links to paths open in the chosen app. */
export function BackendMarkdown(props: MarkdownProps) {
    const box = useRef<HTMLDivElement>(null);
    useBackendAnchors(box, props.md);

    return (
        <div ref={box} className="contents">
            <Markdown {...props} />
        </div>
    );
}
