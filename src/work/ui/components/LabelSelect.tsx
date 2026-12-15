/**
 * A form field that picks a type, a severity or a project: each choice and the picked value drawn by the label
 * component (the icon, colour and fill the settings give it), searchable, in the field look of the dialogs' other
 * menus (FieldTrigger, as the New item dialog draws them). A project field can take a new name. The power dialogs and
 * the template editor use it.
 */
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { FieldTrigger } from "@app/work/ui/components/pickers/FieldPicker";
import { type LabelKind, labelWords } from "@app/work/ui/lib/labels";
import { ITEM_TYPES } from "@genesiscz/utils/work/model/vocab";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { useId } from "react";

/** The types a dialog makes; a handoff comes from the handoff dialog only. */
export const TYPES_TO_MAKE = ITEM_TYPES.filter((type) => type !== "handoff");

export interface LabelSelectProps {
    kind: LabelKind;
    label: string;
    value: string;
    values: readonly string[];
    onChange: (value: string) => void;
    /** The choice for no value ("Not judged", "Every project"), first, in plain words. */
    none?: { value: string; label: string };
    /** What the field says while nothing is picked and there is no "none" choice. */
    placeholder?: string;
    /** A typed name that is not in the list becomes the value (a new project). */
    allowNew?: boolean;
    disabled?: boolean;
}

export function LabelSelect({
    kind,
    label,
    value,
    values,
    onChange,
    none,
    placeholder = "Pick one",
    allowNew = false,
    disabled = false,
}: LabelSelectProps) {
    const id = useId();
    const picked = value !== "" && value !== none?.value;
    const words = picked ? labelWords(kind, value) : (none?.label ?? placeholder);
    const options = [
        ...(none === undefined ? [] : [{ value: none.value, label: none.label }]),
        ...values.map((one) => ({
            value: one,
            label: labelWords(kind, one),
            lead: <LabelIcon kind={kind} value={one} />,
        })),
    ];

    return (
        <div className="grid min-w-0 gap-[var(--arc-space-2)]" data-label-select={kind}>
            <span id={id} className="text-[length:var(--arc-text-sm)] font-medium">
                {label}
            </span>
            <Combobox
                label={label}
                value={value}
                options={options}
                onChange={(next) => onChange(next)}
                allowCustom={allowNew}
                customWords="New project:"
                disabled={disabled}
            >
                <FieldTrigger disabled={disabled} aria-label={`${label}: ${words}`}>
                    {picked ? (
                        <LabelChip kind={kind} value={value} />
                    ) : (
                        <span className="truncate text-[var(--arc-text-muted)]">{words}</span>
                    )}
                </FieldTrigger>
            </Combobox>
        </div>
    );
}
