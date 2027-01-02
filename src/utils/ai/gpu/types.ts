import type { GpuCompanyId } from "./companies";
import type { GpuModelId } from "./models";

export type GpuState = { kind: "asleep" } | { kind: "starting" } | { kind: "awake" } | { kind: "unknown"; why: string };

/** What runs. It names no company. */
export interface GpuModel {
    readonly id: GpuModelId;
    readonly title: string;
    readonly page: string;
    readonly machine: { gpu: "H100"; cpus: number; memoryGb: number };
    /** Seconds until it answers: the first start ever, a usual one, and the most before it is given up. */
    readonly startSec: { first: number; usual: number; most: number };
    /** The server ends a request after this. */
    readonly requestSec: number;
}

/** From the key store only. It never stands in a file, a log or a command line. */
export interface GpuLogin {
    callKey: string;
}

export interface GpuDeployOrder {
    model: GpuModel;
    idleSec: number;
    /** The key that the account already has. Absent: the company makes one. */
    login?: GpuLogin;
    signal?: AbortSignal;
    progress?(share: number | null, words: string): void;
}

/** Who runs it. It names no model. */
export interface GpuCompany {
    readonly id: GpuCompanyId;
    readonly title: string;
    readonly site: string;
    readonly budget: { page: string; words: string };
    usdPerSec(machine: GpuModel["machine"]): number;
    missingProgram(): Promise<{ name: string; install: string } | null>;
    /**
     * A short hash of the files of this tool that decide what runs at the company for a model. It is compared with the
     * hash of the set-up. Null: this copy of the tool has no app for the model.
     */
    program(model: GpuModelId): string | null;
    /**
     * Where the login of this Mac points now, such as a workspace. Every command of the company acts there, whatever
     * the account of the call key is.
     */
    place(): Promise<string>;
    deploy(order: GpuDeployOrder): Promise<{ url: string; login: GpuLogin }>;
    /**
     * From the management side only: it never touches the server, so it never wakes it. Null: nothing has this name.
     * The address is null when the company lists none.
     */
    find(model: GpuModelId): Promise<{ url: string | null; state: GpuState } | null>;
    /** What this month cost so far at the company, or null when it cannot be read. */
    billUsd(model: GpuModelId): Promise<number | null>;
    headers(login: GpuLogin): Record<string, string>;
    remove(model: GpuModelId): Promise<void>;
}
