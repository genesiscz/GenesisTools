import { ps5Profile } from "@app/bazar/lib/profiles/ps5/profile";

export const PROFILES = { ps5: ps5Profile } as const;
export type ProfileId = keyof typeof PROFILES;
