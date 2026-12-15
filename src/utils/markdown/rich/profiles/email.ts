import type { RichProfile } from "./types";

const MONO = "font-family: Menlo, Consolas, monospace; font-size: 13px; background: #f6f8fa";

export const emailProfile: RichProfile = {
    name: "email",
    description:
        "Outlook and Apple Mail: standard HTML with inline CSS, because a mail client drops <style> and classes",
    rewrites: { numbersAsText: false, codeOutOfLists: false, plainCode: true, headingsAsBold: false },
    inlineStyles: {
        pre: `${MONO}; padding: 8px 10px; border-radius: 4px; white-space: pre-wrap`,
        code: `${MONO}; padding: 1px 4px; border-radius: 3px`,
        blockquote: "margin: 0; padding-left: 12px; border-left: 3px solid #d0d7de; color: #57606a",
        table: "border-collapse: collapse",
        th: "border: 1px solid #d0d7de; padding: 4px 8px; text-align: left",
        td: "border: 1px solid #d0d7de; padding: 4px 8px",
    },
};
