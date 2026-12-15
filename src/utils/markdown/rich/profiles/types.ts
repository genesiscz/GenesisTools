/** The rewrites that let a paste target keep the HTML it is given. Each one answers something the target drops. */
export interface RichRewrites {
    /** The target ignores `<ol start>`: write each number as text at the start of a paragraph. */
    numbersAsText: boolean;
    /** The target loses a code block inside a list item: end the list before the block. */
    codeOutOfLists: boolean;
    /** The target drops a code block that carries a language class. */
    plainCode: boolean;
    /** The target keeps only some heading levels: write each heading as a bold paragraph. */
    headingsAsBold: boolean;
}

export type RichStyledTag = "pre" | "code" | "blockquote" | "table" | "th" | "td";

export interface RichProfile {
    name: string;
    description: string;
    /** Which rewrites a real paste into the target confirmed; absent when no paste confirmed any. */
    confirmedBy?: string;
    rewrites: RichRewrites;
    /** Inline CSS for targets that drop `<style>` and classes. */
    inlineStyles?: Partial<Record<RichStyledTag, string>>;
}
