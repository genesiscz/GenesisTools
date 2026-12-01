import { defineSourceType } from "@app/bazar/lib/pipeline/define";
import type { TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { extractJsonLd, type JsonLdProduct } from "@app/fetch/lib/jsonld";

/** Product nodes from the JSON-LD blocks of each page, optionally only of the given schema.org types. */
export const jsonld = defineSourceType(
    { kind: "jsonld", describe: "schema.org Product nodes from JSON-LD blocks" },
    (step) =>
        (opts: { types?: readonly string[] } = {}) =>
            step<readonly TextPage[], JsonLdProduct[]>(async (pages) => {
                const products: JsonLdProduct[] = [];
                let parseErrors = 0;

                for (const page of pages) {
                    const data = extractJsonLd(page.body);
                    parseErrors += data.parseErrors;
                    const wanted = opts.types;
                    products.push(...data.products.filter((product) => !wanted || wanted.includes(product.type)));
                }

                return { data: products, coverage: parseErrors > 0 ? { skipped: { jsonld_parse: parseErrors } } : {} };
            })
);
