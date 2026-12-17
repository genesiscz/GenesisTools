/**
 * A form field that picks one of a few fixed choices (Split's "The picked lines become" and "Place", Handoff's "Do" and
 * "For", the Template menu): the label above, the field look and the chevron of every other list in the dialogs
 * (FieldTrigger in PickField, as the New item dialog draws them), and the app's own list. A type, a severity or a
 * project is a LabelSelect instead, so its choices show their labels.
 */
import { Combobox } from "@ui/vitrinka/collection/combobox";
import type { ReactNode } from "react";
import { FieldTrigger, PickField } from "./FieldPicker";

export interface ChoiceFieldOption<T extends string> {
    value: T;
    label: string;
    /** A line beside the choice that says what it does. */
    hint?: string;
}

export interface ChoiceFieldProps<T extends string> {
    label: string;
    value: T;
    options: readonly ChoiceFieldOption<T>[];
    onChange: (value: T) => void;
    /** A line under the field: what the choice will do, or why it is locked. */
    note?: ReactNode;
    disabled?: boolean;
}

export function ChoiceField<T extends string>({
    label,
    value,
    options,
    onChange,
    note,
    disabled = false,
}: ChoiceFieldProps<T>) {
    const picked = options.find((option) => option.value === value);

    return (
        <PickField label={label} note={note}>
            {(labelId) => (
                <Combobox
                    label={label}
                    value={value}
                    options={options.map((option) => ({ value: option.value, label: option.label, hint: option.hint }))}
                    searchPlaceholder="Find a choice"
                    disabled={disabled}
                    onChange={(next) => {
                        const match = options.find((option) => option.value === next);

                        if (match !== undefined) {
                            onChange(match.value);
                        }
                    }}
                >
                    <FieldTrigger aria-labelledby={labelId} disabled={disabled} data-choice-field="">
                        <span className="truncate">{picked?.label ?? value}</span>
                    </FieldTrigger>
                </Combobox>
            )}
        </PickField>
    );
}
