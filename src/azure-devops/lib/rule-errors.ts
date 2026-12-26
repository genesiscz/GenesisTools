import { AdoHttpError } from "@app/azure-devops/cli.utils";
import type { TypeFieldInput } from "@app/azure-devops/lib/field-manifest";
import type { JsonPatchOperation, WorkItemFull, WorkItemType } from "@app/azure-devops/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";

const MAX_LISTED_VALUES = 30;

/** Why a rule refused a field, by the `invalid…` flag of its `fieldStatusFlags`. */
const FLAG_REASONS: Record<string, string> = {
    invalidEmpty: "has no value",
    invalidListValue: "has a value that is not in its list",
    invalidNotEmpty: "must stay empty",
    invalidNotOldValue: "must keep its old value",
    invalidOldValue: "must change",
    invalidFormat: "has the wrong format",
    invalidType: "has the wrong type",
    invalidTooLong: "is too long",
    invalidDate: "has an invalid date",
    invalidPath: "names a path that does not exist",
    invalidCharacters: "has characters it does not allow",
};

/** One field that a work item rule refused (TF401320). */
export interface RuleFieldError {
    referenceName: string;
    flags: string[];
    message: string;
}

interface RawRuleError {
    fieldReferenceName?: string | null;
    fieldStatusFlags?: string | null;
    errorMessage?: string | null;
    ruleValidationErrors?: RawRuleError[] | null;
}

interface RuleErrorBody {
    customProperties?: { RuleValidationErrors?: RawRuleError[] | null } | null;
}

/** What creating a work item needs from the API, so a test can stand in for it. */
export interface WorkItemCreator {
    createWorkItem(type: WorkItemType, operations: JsonPatchOperation[]): Promise<WorkItemFull>;
    getWorkItemTypeFields(type: string): Promise<TypeFieldInput[]>;
}

/** Azure DevOps refused a new work item because rules reject some fields. The message names each field. */
export class WorkItemRuleError extends Error {
    readonly fields: RuleFieldError[];

    constructor({ message, fields, cause }: { message: string; fields: RuleFieldError[]; cause: AdoHttpError }) {
        super(message, { cause });
        this.name = "WorkItemRuleError";
        this.fields = fields;
    }
}

/** The refused fields of a TF401320 answer (`customProperties.RuleValidationErrors`); none for any other body. */
export function parseRuleValidationErrors(body: string): RuleFieldError[] {
    let parsed: RuleErrorBody | null;

    try {
        parsed = SafeJSON.parse(body, { strict: true });
    } catch (error) {
        logger.debug({ error }, "[ado] a 400 answer that is not JSON has no rule errors");
        return [];
    }

    const found = new Map<string, RuleFieldError>();
    const visit = (list: RawRuleError[] | null | undefined): void => {
        for (const raw of Array.isArray(list) ? list : []) {
            if (!raw) {
                continue;
            }

            if (raw.fieldReferenceName && !found.has(raw.fieldReferenceName)) {
                found.set(raw.fieldReferenceName, {
                    referenceName: raw.fieldReferenceName,
                    flags: (raw.fieldStatusFlags ?? "")
                        .split(",")
                        .map((flag) => flag.trim())
                        .filter(Boolean),
                    message: raw.errorMessage ?? "",
                });
            }

            visit(raw.ruleValidationErrors);
        }
    };

    visit(parsed?.customProperties?.RuleValidationErrors);

    return [...found.values()];
}

function reasonOf(flags: string[]): string {
    const reasons = flags.filter((flag) => flag.startsWith("invalid")).map((flag) => FLAG_REASONS[flag] ?? flag);
    const required = flags.includes("required") ? ["required"] : [];

    return [...required, ...reasons].join(", ") || flags.join(", ");
}

/** One line per refused field with its allowed values, then the template line that sets the first field. */
export function explainRuleErrors({
    type,
    errors,
    typeFields,
}: {
    type: string;
    errors: RuleFieldError[];
    typeFields: TypeFieldInput[] | null;
}): string {
    const count = errors.length === 1 ? "1 field" : `${errors.length} fields`;
    const lines = [`Azure DevOps refused the ${type}: a rule rejects ${count} (TF401320).`];
    const fieldOf = (referenceName: string) => typeFields?.find((field) => field.referenceName === referenceName);

    for (const error of errors) {
        const field = fieldOf(error.referenceName);
        const label =
            field?.name && field.name !== error.referenceName
                ? `${field.name} (${error.referenceName})`
                : error.referenceName;
        lines.push(`  ${label}: ${reasonOf(error.flags) || error.message || "Azure DevOps gave no reason"}`);

        const values = field?.allowedValues ?? [];

        if (values.length > 0) {
            const more = values.length > MAX_LISTED_VALUES ? ` | … ${values.length - MAX_LISTED_VALUES} more` : "";
            lines.push(`    allowed: ${values.slice(0, MAX_LISTED_VALUES).join(" | ")}${more}`);
        }
    }

    // A field a rule wants empty gets no example value: it is left out or cleared.
    const emptied = errors.filter((error) => error.flags.includes("invalidNotEmpty"));
    const valued = errors.filter((error) => !error.flags.includes("invalidNotEmpty"));

    if (emptied.length > 0) {
        const names = emptied.map((error) => error.referenceName).join(", ");
        lines.push(`Leave ${names} out of "fields" in the template, or clear it: a rule wants it empty.`);
    }

    if (valued.length > 0) {
        const first = valued[0];
        const example = fieldOf(first.referenceName)?.allowedValues?.[0] ?? "<value>";
        const which = emptied.length > 0 ? "every other field" : "each field";
        lines.push(`Give ${which} a value. In a template, add it to "fields" under its reference name, for example:`);
        lines.push(`  ${SafeJSON.stringify(first.referenceName)}: ${SafeJSON.stringify(example)}`);
    }

    if (typeFields === null) {
        lines.push(`The allowed values are missing: the fields of ${type} did not load.`);
    }

    return lines.join("\n");
}

/** `createWorkItem` that turns a TF401320 refusal into a `WorkItemRuleError` naming each field and its allowed values. */
export async function createWorkItemExplained({
    api,
    type,
    operations,
}: {
    api: WorkItemCreator;
    type: WorkItemType;
    operations: JsonPatchOperation[];
}): Promise<WorkItemFull> {
    try {
        return await api.createWorkItem(type, operations);
    } catch (error) {
        if (!(error instanceof AdoHttpError) || error.status !== 400) {
            throw error;
        }

        const fields = parseRuleValidationErrors(error.body);

        if (fields.length === 0) {
            throw error;
        }

        const typeFields = await api.getWorkItemTypeFields(type).catch((typeError: unknown) => {
            logger.debug(
                { error: typeError, type },
                "[ado] the fields of the type did not load for the rule explanation"
            );
            return null;
        });

        throw new WorkItemRuleError({
            message: explainRuleErrors({ type, errors: fields, typeFields }),
            fields,
            cause: error,
        });
    }
}
