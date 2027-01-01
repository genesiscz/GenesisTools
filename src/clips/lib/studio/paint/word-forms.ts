import { z } from "zod";

/** A word after a number that counts: one text for every number, or its forms, as "1 hodina, 2 hodiny, 5 hodin". */
export const wordFormsSchema = z.union([
    z.string(),
    z.object({ one: z.string(), few: z.string().optional(), many: z.string().optional(), other: z.string() }).strict(),
]);
export type WordForms = z.infer<typeof wordFormsSchema>;

export function wordFor(forms: WordForms, count: number, language: string): string {
    if (typeof forms === "string") {
        return forms;
    }

    const rule = new Intl.PluralRules(language).select(count);
    return (rule === "one" || rule === "few" || rule === "many" ? forms[rule] : undefined) ?? forms.other;
}
