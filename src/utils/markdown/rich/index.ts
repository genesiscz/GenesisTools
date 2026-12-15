import type { RichProfile } from "./profiles";
import { renderRichHtml } from "./render";
import { cutSections, type SectionCut } from "./sections";

export {
    isRichProfileName,
    RICH_PROFILE_NAMES,
    type RichProfile,
    type RichProfileName,
    type RichRewrites,
    richProfile,
} from "./profiles";
export { calloutsAsQuotes, renderRichHtml } from "./render";
export {
    cutSections,
    listHeadings,
    type MarkdownHeading,
    type SectionCut,
    SectionNotFoundError,
    stripFrontmatter,
} from "./sections";

export interface RichCopy {
    /** The HTML a paste target reads. */
    html: string;
    /** The markdown after the cut, for a target that takes plain text. */
    text: string;
}

/** Cuts the markdown to the wanted sections and renders it for one paste target. */
export function buildRichCopy(input: { markdown: string; profile: RichProfile } & SectionCut): RichCopy {
    const text = cutSections(input.markdown, { section: input.section, excludeSections: input.excludeSections });

    return { html: renderRichHtml(text, input.profile), text };
}
