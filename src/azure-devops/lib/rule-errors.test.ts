import { describe, expect, test } from "bun:test";
import { AdoHttpError } from "@app/azure-devops/cli.utils";
import type { TypeFieldInput } from "@app/azure-devops/lib/field-manifest";
import {
    createWorkItemExplained,
    explainRuleErrors,
    parseRuleValidationErrors,
    type WorkItemCreator,
    WorkItemRuleError,
} from "@app/azure-devops/lib/rule-errors";
import { SafeJSON } from "@genesiscz/utils/json";

const RULE_BODY = SafeJSON.stringify({
    $id: "1",
    customProperties: {
        FieldReferenceName: null,
        ErrorMessage: "TF401320: Rule Error for field Severity. One additional error occurred during validation.",
        RuleValidationErrors: [
            {
                fieldReferenceName: "Microsoft.VSTS.Common.Severity",
                fieldStatusFlags: "required, hasValues, limitedToValues, invalidEmpty",
                errorMessage: "TF401320: Rule Error for field Severity.",
                ruleValidationErrors: null,
            },
            {
                fieldReferenceName: "Custom.Example",
                fieldStatusFlags: "required, hasValues, limitedToValues, allowsOldValue, invalidEmpty",
                errorMessage: "TF401320: Rule Error for field Example.",
                ruleValidationErrors: [
                    {
                        fieldReferenceName: "Custom.Nested",
                        fieldStatusFlags: "invalidListValue",
                        errorMessage: "TF401320: Rule Error for field Nested.",
                    },
                ],
            },
        ],
    },
    typeKey: "RuleValidationException",
});

const TYPE_FIELDS: TypeFieldInput[] = [
    {
        referenceName: "Microsoft.VSTS.Common.Severity",
        name: "Severity",
        alwaysRequired: true,
        allowedValues: ["1 - Critical", "2 - High", "3 - Medium", "4 - Low"],
    },
    {
        referenceName: "Custom.Example",
        name: "Example",
        allowedValues: Array.from({ length: 35 }, (_, index) => `R${index + 1}`),
    },
];

function refusingApi(body: string, typeFields: () => Promise<TypeFieldInput[]>): WorkItemCreator {
    return {
        createWorkItem: async () => {
            throw new AdoHttpError({ method: "POST", url: "https://example.invalid/wit", status: 400, body });
        },
        getWorkItemTypeFields: typeFields,
    };
}

describe("parseRuleValidationErrors", () => {
    test("reads every refused field with its flags, nested ones included", () => {
        const fields = parseRuleValidationErrors(RULE_BODY);

        expect(fields.map((field) => field.referenceName)).toEqual([
            "Microsoft.VSTS.Common.Severity",
            "Custom.Example",
            "Custom.Nested",
        ]);
        expect(fields[0].flags).toEqual(["required", "hasValues", "limitedToValues", "invalidEmpty"]);
    });

    test("finds nothing in a body that is not a rule refusal", () => {
        expect(parseRuleValidationErrors("not json")).toEqual([]);
        expect(parseRuleValidationErrors(SafeJSON.stringify({ message: "VS402371: bad request" }))).toEqual([]);
        expect(
            parseRuleValidationErrors(SafeJSON.stringify({ customProperties: { RuleValidationErrors: "x" } }))
        ).toEqual([]);
    });
});

describe("explainRuleErrors", () => {
    test("names each field, why it was refused, its allowed values and the template line", () => {
        const text = explainRuleErrors({
            type: "Bug",
            errors: parseRuleValidationErrors(RULE_BODY),
            typeFields: TYPE_FIELDS,
        });

        expect(text).toContain("Azure DevOps refused the Bug: a rule rejects 3 fields (TF401320).");
        expect(text).toContain("  Severity (Microsoft.VSTS.Common.Severity): required, has no value");
        expect(text).toContain("    allowed: 1 - Critical | 2 - High | 3 - Medium | 4 - Low");
        expect(text).toContain("R30 | … 5 more");
        expect(text).not.toContain("R31");
        expect(text).toContain("  Custom.Nested: has a value that is not in its list");
        expect(text).toContain('  "Microsoft.VSTS.Common.Severity": "1 - Critical"');
    });

    test("still names the fields when the type's fields did not load", () => {
        const text = explainRuleErrors({ type: "Bug", errors: parseRuleValidationErrors(RULE_BODY), typeFields: null });

        expect(text).toContain("  Microsoft.VSTS.Common.Severity: required, has no value");
        expect(text).toContain('  "Microsoft.VSTS.Common.Severity": "<value>"');
        expect(text).toContain("The allowed values are missing: the fields of Bug did not load.");
    });
});

describe("explainRuleErrors flags", () => {
    const refused = (flags: string) =>
        explainRuleErrors({
            type: "Bug",
            errors: [{ referenceName: "Custom.Field", flags: flags.split(", "), message: "" }],
            typeFields: [],
        });

    test("a refusal without flags shows the server's message", () => {
        const text = explainRuleErrors({
            type: "Bug",
            errors: [{ referenceName: "Custom.Field", flags: [], message: "The sprint is closed." }],
            typeFields: null,
        });

        expect(text).toContain("Custom.Field: The sprint is closed.");
    });

    test("an old value is the reason a field must change, a new one the reason it must keep the old", () => {
        expect(refused("invalidOldValue")).toContain("  Custom.Field: must change");
        expect(refused("invalidNotOldValue")).toContain("  Custom.Field: must keep its old value");
    });

    test("a field a rule wants empty is told to stay out of the template, never given an example value", () => {
        const text = refused("invalidNotEmpty");

        expect(text).toContain("  Custom.Field: must stay empty");
        expect(text).toContain('Leave Custom.Field out of "fields" in the template');
        expect(text).not.toContain("Give each field a value");
        expect(text).not.toContain('"Custom.Field": "<value>"');
    });
});

describe("createWorkItemExplained", () => {
    test("a rule refusal becomes a WorkItemRuleError with the allowed values", async () => {
        const api = refusingApi(RULE_BODY, async () => TYPE_FIELDS);
        const attempt = createWorkItemExplained({ api, type: "Bug", operations: [] });

        await expect(attempt).rejects.toBeInstanceOf(WorkItemRuleError);
        await expect(attempt).rejects.toThrow("allowed: 1 - Critical | 2 - High");
    });

    test("the refusal is still explained when the fields cannot be read", async () => {
        const api = refusingApi(RULE_BODY, async () => {
            throw new Error("offline");
        });

        await expect(createWorkItemExplained({ api, type: "Bug", operations: [] })).rejects.toThrow(
            "The allowed values are missing"
        );
    });

    test("any other 400 is thrown as it came", async () => {
        const api = refusingApi(SafeJSON.stringify({ message: "VS402371" }), async () => TYPE_FIELDS);

        await expect(createWorkItemExplained({ api, type: "Bug", operations: [] })).rejects.toBeInstanceOf(
            AdoHttpError
        );
    });
});
