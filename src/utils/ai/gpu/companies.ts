import { createModalCompany } from "./companies/modal/company";
import type { GpuCompany } from "./types";

export const GPU_COMPANY_IDS = ["modal"] as const;
export type GpuCompanyId = (typeof GPU_COMPANY_IDS)[number];

/** A second company is one folder and one row. The id is the id of its AI provider plugin. */
export const GPU_COMPANIES = { modal: createModalCompany() } satisfies Record<GpuCompanyId, GpuCompany>;

export const isGpuCompanyId = (value: string): value is GpuCompanyId => GPU_COMPANY_IDS.some((id) => id === value);
