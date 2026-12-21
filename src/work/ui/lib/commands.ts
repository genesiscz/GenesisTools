/**
 * Every action that a key, the command menu or a menu runs, in one registry. A view registers its commands while it
 * is on screen and takes them away when it leaves; the menu lists what is registered now. Two registrations of one
 * id: the later one wins until it leaves.
 */
import { useSyncExternalStore } from "react";

export interface WorkCommand {
    id: string;
    title: string;
    /** The keys that run it, as the key sheet prints them ("c", "mod+z"). */
    keys?: string[];
    /** False hides it from the menu; absent means always. */
    when?: () => boolean;
    run: () => void;
    group?: string;
}

interface Registration {
    token: symbol;
    command: WorkCommand;
}

let registered: readonly Registration[] = [];
let visible: readonly WorkCommand[] = [];
const listeners = new Set<() => void>();

/** The last registration of each id, in the order the ids first appeared. */
function latestPerId(list: readonly WorkCommand[]): WorkCommand[] {
    const byId = new Map<string, WorkCommand>();

    for (const command of list) {
        byId.set(command.id, command);
    }

    return [...byId.values()];
}

function changed(): void {
    visible = latestPerId(registered.map((entry) => entry.command));

    for (const listener of listeners) {
        listener();
    }
}

/** Adds the commands; the function it returns takes exactly these registrations away again. */
export function registerCommands(commands: WorkCommand[]): () => void {
    // The token is the registration: two callers may hand in one command object.
    const token = Symbol("registration");
    registered = [...registered, ...commands.map((command) => ({ token, command }))];
    changed();

    return () => {
        registered = registered.filter((entry) => entry.token !== token);
        changed();
    };
}

/** Every command registered now, whether or not its `when` holds. */
export function currentCommands(): readonly WorkCommand[] {
    return visible;
}

/** Runs a command by id when it is registered and its `when` holds; false otherwise. */
export function runCommand(id: string): boolean {
    const command = visible.find((entry) => entry.id === id);

    if (command === undefined || command.when?.() === false) {
        return false;
    }

    command.run();
    return true;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** The registered commands; the menu filters them by `when` when it opens. */
export function useCommands(): WorkCommand[] {
    return useSyncExternalStore(subscribe, currentCommands, currentCommands) as WorkCommand[];
}
