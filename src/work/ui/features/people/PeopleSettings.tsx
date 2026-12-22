/**
 * The people of a hosted store (P15), for an admin: add a person, set the access, revoke or restore, and make an
 * invite code the page shows one time. The person joins with that code on the join screen. The store refuses the
 * last admin's revoke or lowering itself (LAST_ADMIN), and this group shows its words.
 */
import { ReadError, refusalWords } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { CONTROL_CLASS } from "@app/work/ui/features/settings/parts";
import { workClient } from "@app/work/ui/lib/connection";
import { formatDate } from "@app/work/ui/lib/dates";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { ACCESS_LEVELS, type Access, type Person } from "@genesiscz/utils/work/people/types";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";

const ACCESS_LABEL: Record<Access, string> = { reader: "Reader", member: "Member", admin: "Admin" };
const ACCESS_DETAIL: Record<Access, string> = {
    reader: "reads the store",
    member: "reads and writes items",
    admin: "also adds people and sets connections",
};

export function PeopleSettings() {
    const people = useQuery(workQuery("people", {}));
    const [problem, setProblem] = useState<string | null>(null);
    const [shown, setShown] = useState<{ person: string; code: string; expiresTs: string } | null>(null);

    return (
        <section aria-label="People" className="pt-5 pb-6">
            <h2 className="px-[var(--work-pad-x)] pb-1 text-[0.75rem] font-medium text-muted-foreground">People</h2>
            <div className="border-t border-[var(--work-hairline)]">
                <AddPerson
                    onAdded={() => {
                        setProblem(null);
                        setShown(null);
                    }}
                    onProblem={setProblem}
                />
                {problem !== null && (
                    <p
                        className="border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2 text-[0.8125rem] work-tone-danger"
                        role="alert"
                    >
                        {problem}
                    </p>
                )}
                {people.data === undefined ? (
                    people.isError ? (
                        <ReadError what="The people" read={people} className="px-[var(--work-pad-x)] py-2.5" />
                    ) : (
                        <LoadingRows />
                    )
                ) : (
                    <ul>
                        {people.data.people.map((person) => (
                            <PersonRow
                                key={person.id}
                                person={person}
                                code={shown?.person === person.id ? shown : null}
                                onCode={(made) => setShown({ person: person.id, ...made })}
                                onHideCode={() => setShown(null)}
                                onProblem={setProblem}
                            />
                        ))}
                    </ul>
                )}
            </div>
        </section>
    );
}

/** The drafts of the form that adds a person: one form per store, so one scope. */
export const ADD_PERSON_SCOPE = "people:add";
const ADD_PERSON_STARTS = { handle: "", name: "" };

export function AddPerson({ onAdded, onProblem }: { onAdded: () => void; onProblem: (words: string | null) => void }) {
    const handleId = useId();
    const nameId = useId();
    const accessId = useId();
    // The handle and the name wait as drafts (Escape, the closed sheet, a reload); no secret is in them.
    const draft = useKeptFields(ADD_PERSON_SCOPE, ADD_PERSON_STARTS);
    const { handle, name } = draft.values;
    const [access, setAccess] = useState<Access>("member");
    const add = useWorkWrite("peopleAdd");

    const submit = async (event: FormEvent) => {
        event.preventDefault();

        if (handle.trim() === "" || add.isPending) {
            return;
        }

        onProblem(null);

        try {
            await add.mutateAsync({
                params: { handle: handle.trim(), ...(name.trim() === "" ? {} : { name: name.trim() }), access },
                undo: false,
            });
            draft.clear();
            setAccess("member");
            onAdded();
        } catch (error) {
            onProblem(refusalWords(error));
        }
    };

    return (
        <form
            className="flex flex-wrap items-end gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3"
            onSubmit={(event) => void submit(event)}
            aria-label="Add a person"
        >
            <div className="flex min-w-[7rem] flex-1 flex-col gap-1">
                <label htmlFor={handleId} className="text-[0.75rem] text-muted-foreground">
                    Handle
                </label>
                <input
                    id={handleId}
                    className={CONTROL_CLASS}
                    value={handle}
                    placeholder="dana"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => draft.set({ handle: event.currentTarget.value })}
                />
            </div>
            <div className="flex min-w-[7rem] flex-1 flex-col gap-1">
                <label htmlFor={nameId} className="text-[0.75rem] text-muted-foreground">
                    Name
                </label>
                <input
                    id={nameId}
                    className={CONTROL_CLASS}
                    value={name}
                    placeholder="The handle when empty"
                    autoComplete="off"
                    onChange={(event) => draft.set({ name: event.currentTarget.value })}
                />
            </div>
            <div className="flex flex-col gap-1">
                <label htmlFor={accessId} className="text-[0.75rem] text-muted-foreground">
                    Access
                </label>
                <AccessSelect id={accessId} value={access} onChange={setAccess} />
            </div>
            <Button
                type="submit"
                variant="primary"
                size="sm"
                reason={handle.trim() === "" ? "Type a handle first." : add.isPending ? "Adding." : undefined}
            >
                Add person
            </Button>
        </form>
    );
}

function AccessSelect(props: {
    id?: string;
    label?: string;
    value: Access;
    disabled?: boolean;
    onChange: (access: Access) => void;
}) {
    return (
        <select
            id={props.id}
            aria-label={props.label}
            className={CONTROL_CLASS}
            value={props.value}
            disabled={props.disabled}
            onChange={(event) => {
                const picked = ACCESS_LEVELS.find((level) => level === event.currentTarget.value);

                if (picked !== undefined) {
                    props.onChange(picked);
                }
            }}
        >
            {ACCESS_LEVELS.map((level) => (
                <option key={level} value={level} title={ACCESS_DETAIL[level]}>
                    {ACCESS_LABEL[level]}
                </option>
            ))}
        </select>
    );
}

function PersonRow(props: {
    person: Person;
    code: { code: string; expiresTs: string } | null;
    onCode: (made: { code: string; expiresTs: string }) => void;
    onHideCode: () => void;
    onProblem: (words: string | null) => void;
}) {
    const { person } = props;
    const set = useWorkWrite("peopleSet");
    const revoked = person.revokedTs !== null;
    const invite = useMutation({
        mutationFn: async () => (await workClient()).codes({ kind: "invite", person: person.id }),
        onMutate: () => props.onProblem(null),
        onSuccess: props.onCode,
        onError: (error) => props.onProblem(refusalWords(error)),
    });
    const change = (patch: { access?: Access; revoked?: boolean }) => {
        props.onProblem(null);
        void set
            .mutateAsync({ params: { person: person.id, ...patch }, undo: false })
            .catch((error: unknown) => props.onProblem(refusalWords(error)));
    };
    const detail = revoked
        ? `@${person.handle}, revoked ${formatDate(person.revokedTs ?? person.createdTs, "relative")}`
        : `@${person.handle}, ${ACCESS_DETAIL[person.access]}, added ${formatDate(person.createdTs, "relative")}`;

    return (
        <>
            <li
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2.5"
                data-revoked={revoked || undefined}
            >
                <div className="min-w-[10rem] flex-1">
                    <p
                        className={`text-[0.8125rem] leading-5 font-medium ${revoked ? "text-muted-foreground line-through" : ""}`}
                    >
                        {person.name}
                    </p>
                    <p className="text-[0.75rem] leading-4 text-muted-foreground">{detail}</p>
                </div>
                {!revoked && (
                    <>
                        <AccessSelect
                            label={`Access of ${person.name}`}
                            value={person.access}
                            disabled={set.isPending}
                            onChange={(access) => change({ access })}
                        />
                        <Button
                            size="sm"
                            variant="secondary"
                            reason={invite.isPending ? "Making the code." : undefined}
                            onClick={() => invite.mutate()}
                        >
                            Invite code
                        </Button>
                    </>
                )}
                <Button
                    size="sm"
                    variant={revoked ? "secondary" : "ghost"}
                    reason={set.isPending ? "Saving." : undefined}
                    onClick={() => change({ revoked: !revoked })}
                    title={revoked ? undefined : "Ends every device of this person at once"}
                >
                    {revoked ? "Restore" : "Revoke"}
                </Button>
            </li>
            {props.code !== null && (
                <OneTimeCode
                    code={props.code.code}
                    expiresTs={props.code.expiresTs}
                    detail={`Give it to ${person.name}; they type it on the join screen. It works once.`}
                    onHide={props.onHideCode}
                />
            )}
        </>
    );
}

/** A code the page shows one time: it is in no query and goes with "Hide" or the closed sheet. */
export function OneTimeCode(props: { code: string; expiresTs: string; detail: string; onHide: () => void }) {
    // The code that went to the clipboard: a new code shows "Copy" again, and a late copy of the old one changes nothing.
    const [copiedCode, setCopiedCode] = useState<string | null>(null);
    const copied = copiedCode === props.code;

    return (
        <li className="flex flex-wrap items-center gap-3 border-b border-[var(--work-hairline)] bg-[var(--work-wash)] px-[var(--work-pad-x)] py-3">
            <div className="min-w-[12rem] flex-1">
                <p className="font-mono text-base tracking-widest select-all" aria-label="The code">
                    {props.code}
                </p>
                <p className="text-[0.75rem] leading-4 text-muted-foreground">
                    {props.detail} It ends {formatDate(props.expiresTs, "relative")}; this page shows it only now.
                </p>
            </div>
            <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                    const code = props.code;
                    void navigator.clipboard.writeText(code).then(
                        () => setCopiedCode(code),
                        (error: unknown) => console.debug("[work account] the code was not copied", error)
                    );
                }}
            >
                {copied ? "Copied" : "Copy"}
            </Button>
            <Button size="sm" variant="ghost" onClick={props.onHide}>
                Hide
            </Button>
        </li>
    );
}
