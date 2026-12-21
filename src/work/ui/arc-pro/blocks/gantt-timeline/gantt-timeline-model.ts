// Installed from the Arc registry (https://uiarc.dev) by scripts/ui/arc-add.ts. Arc Pro licence, not this project's licence: see NOTICE.md in src/work/ui/arc-pro. A reinstall overwrites local edits.
import type { PersonId } from "../../lib/media";
import { person } from "../../lib/media";
import type { GanttGroup, GanttTask, GanttTeam, GanttTone } from "./gantt-timeline-data";

export type GanttZoom = "day" | "week" | "month";
export type GanttGrouping = "phase" | "team" | "owner";
export type GanttStatus = "done" | "on-track" | "behind" | "conflict" | "upcoming";

export const DAY = 86_400_000;
export const parse = (iso: string) => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d); };
export const toIso = (time: number) => new Date(time).toISOString().slice(0, 10);
export const short = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const weekdayShort = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
export const monthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
export const monthShort = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

/** A task placed on the calendar: day offsets from the origin, its derived status, and its team colour. */
export interface Plan {
  task: GanttTask;
  start: number;
  /** Length in days; 0 for a milestone. */
  len: number;
  late: boolean;
  status: GanttStatus;
  tone: GanttTone;
}

export interface Lane {
  id: string;
  name: string;
  tone?: GanttTone;
  team?: GanttTeam;
  person?: PersonId;
  members: Plan[];
}

export const STATUS_LABEL: Record<GanttStatus, string> = { done: "Done", "on-track": "On track", behind: "Behind", conflict: "Conflict", upcoming: "Not started" };

/** Working days between two day offsets, inclusive, counting from a calendar origin. */
export function workdays(origin: number, start: number, len: number) {
  let count = 0;
  for (let day = start; day < start + len; day++) { const weekday = new Date(origin + day * DAY).getUTCDay(); if (weekday !== 0 && weekday !== 6) count++; }
  return count;
}

export function buildPlans(tasks: GanttTask[], origin: number, todayDay: number, teams: GanttTeam[]): Plan[] {
  const base = tasks.map(task => {
    const start = Math.round((parse(task.start) - origin) / DAY);
    return { task, start, len: task.milestone ? 0 : Math.max(1, Math.round((parse(task.end) - parse(task.start)) / DAY) + 1) };
  });
  const byId = new Map(base.map(plan => [plan.task.id, plan]));
  return base.map(plan => {
    const late = !!plan.task.dependsOn?.some(id => { const before = byId.get(id); return before && plan.start < before.start + before.len; });
    const progress = plan.task.progress ?? 0;
    let status: GanttStatus;
    if (plan.task.milestone) status = plan.start < todayDay ? "done" : late ? "conflict" : "upcoming";
    else if (progress >= 1) status = "done";
    else if (late) status = "conflict";
    else if (plan.start > todayDay) status = progress > 0 ? "on-track" : "upcoming";
    else {
      const expected = clamp((todayDay - plan.start + 1) / plan.len, 0, 1);
      // Two days in before a slow start counts as behind, so a task that began today is not flagged.
      status = todayDay - plan.start >= 2 && progress < expected - .15 ? "behind" : "on-track";
    }
    const tone = teams.find(team => team.id === plan.task.team)?.tone ?? "sky";
    return { ...plan, late, status, tone };
  });
}

export function buildLanes(grouping: GanttGrouping, plans: Plan[], groups: GanttGroup[], teams: GanttTeam[]): Lane[] {
  if (grouping === "phase") return groups.map(group => ({ id: group.id, name: group.name, members: plans.filter(plan => plan.task.group === group.id) }));
  if (grouping === "team") {
    const lanes: Lane[] = teams.map(team => ({ id: `team:${team.id}`, name: team.name, tone: team.tone, team, members: plans.filter(plan => plan.task.team === team.id) }));
    const loose = plans.filter(plan => !teams.some(team => team.id === plan.task.team));
    if (loose.length) lanes.push({ id: "team:none", name: "No team", members: loose });
    return lanes.filter(lane => lane.members.length);
  }
  const owners: PersonId[] = [];
  plans.forEach(plan => { if (plan.task.assignee && !owners.includes(plan.task.assignee)) owners.push(plan.task.assignee); });
  const lanes: Lane[] = owners.map(id => ({ id: `owner:${id}`, name: person(id).name, person: id, members: plans.filter(plan => plan.task.assignee === id) }));
  const loose = plans.filter(plan => !plan.task.assignee);
  if (loose.length) lanes.push({ id: "owner:none", name: "Unassigned", members: loose });
  return lanes;
}

/** Share of the work done, weighted by length. Milestones carry no work. */
export function doneShare(plans: Plan[]) {
  const work = plans.filter(plan => !plan.task.milestone), total = work.reduce((sum, plan) => sum + plan.len, 0);
  return total ? work.reduce((sum, plan) => sum + plan.len * (plan.task.progress ?? 0), 0) / total : 0;
}

/** (GenesisTools) The days a calendar shows: origin is a UTC Monday, days a multiple of 7. */
export interface CalendarSpan { origin: number; days: number }

/** (GenesisTools) The span of a plan and today, with a week before and four after. */
export function calendarSpan(tasks: readonly GanttTask[], today: string): CalendarSpan {
  const starts = tasks.map(task => parse(task.start)), ends = tasks.map(task => parse(task.milestone ? task.start : task.end));
  const first = Math.min(...starts, parse(today)) - 7 * DAY, last = Math.max(...ends, parse(today)) + 28 * DAY;
  const origin = first - ((new Date(first).getUTCDay() + 6) % 7) * DAY;
  return { origin, days: Math.ceil((last - origin) / DAY / 7) * 7 };
}

/** (GenesisTools) "current" widened to hold "needed"; the same object when it already does, so it can sit in state. */
export function coverSpan(current: CalendarSpan, needed: CalendarSpan): CalendarSpan {
  const origin = Math.min(current.origin, needed.origin);
  const end = Math.max(current.origin + current.days * DAY, needed.origin + needed.days * DAY);
  if (origin === current.origin && end === current.origin + current.days * DAY) return current;
  return { origin, days: Math.ceil((end - origin) / DAY / 7) * 7 };
}

/** (GenesisTools) Who the owner filter offers: the plan's owners, and any still picked so it can be unpicked. */
export function ownerIds(tasks: readonly GanttTask[], picked: readonly PersonId[]): PersonId[] {
  const ids = new Set<PersonId>();
  for (const task of tasks) if (task.assignee) ids.add(task.assignee);
  for (const id of picked) ids.add(id);
  return [...ids];
}

/** (GenesisTools) The dates a released bar commits. A start handle never moves the inclusive end, however far it went. */
export function committedSpan(mode: "move" | "start" | "end", bar: { start: number; len: number }, plan: { start: number; len: number }, milestone: boolean): { start: number; len: number } {
  if (milestone) return { start: Math.round(bar.start), len: 0 };
  if (mode === "start") {
    const end = plan.start + plan.len;
    const start = Math.min(Math.round(bar.start), end - 1);
    return { start, len: end - start };
  }

  return { start: Math.round(bar.start), len: Math.max(1, Math.round(bar.len)) };
}
