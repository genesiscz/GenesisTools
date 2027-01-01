import type { BrainSources } from "../ask";
import { mailSource } from "./mail";
import { meetingsSource } from "./meetings";
import { notesSource } from "./notes";
import { sessionsSource } from "./sessions";
import { teamsSource } from "./teams";
import { workSource } from "./work";

/** Every place that a question reads, in the order that the answer names them. */
export const brainSources = (folder: string | undefined): BrainSources => ({
    notes: notesSource(folder),
    work: workSource,
    sessions: sessionsSource,
    meetings: meetingsSource,
    mail: mailSource,
    teams: teamsSource,
});
