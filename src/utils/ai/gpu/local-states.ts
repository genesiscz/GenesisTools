/** The states of a rented GPU as this Mac knows them. No imports: the schemas of the windows load at the start of every tool. */
export const GPU_LOCAL_STATES = ["not-set-up", "asleep", "starts", "awake", "limit"] as const;
export type GpuLocalState = (typeof GPU_LOCAL_STATES)[number];
