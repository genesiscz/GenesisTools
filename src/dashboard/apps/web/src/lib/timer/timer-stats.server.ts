/**
 * Productivity and focus aggregation over the activity log.
 *
 * Server-only on purpose: these plain functions use the database, so they must not be exported from a
 * *.functions.ts file, which client code imports.
 */

import type { ProductivityStats } from "@dashboard/shared";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { activityLogs, db } from "@/drizzle";

const validPauseDuration = sql`${activityLogs.eventType} = 'pause'
    AND ${activityLogs.newValue} IS NOT NULL
    AND ${activityLogs.previousValue} IS NOT NULL
    AND ${activityLogs.newValue} > ${activityLogs.previousValue}`;
const pauseDuration = sql`${activityLogs.newValue} - ${activityLogs.previousValue}`;
// A work phase that ends while running: its last run has no pause row. The phase-change row stores the
// whole phase (`durationMs`) and the part earlier pause rows already counted (`previousValue`), so only
// the remainder is new tracked time.
const completedWorkDurationMs = sql`json_extract(${activityLogs.metadata}, '$.durationMs')`;
const validCompletedWorkTail = sql`${activityLogs.eventType} = 'pomodoro_phase_change'
    AND json_extract(${activityLogs.metadata}, '$.fromPhase') = 'work'
    AND ${activityLogs.previousValue} IS NOT NULL
    AND json_type(${activityLogs.metadata}, '$.durationMs') IN ('integer', 'real')
    AND ${completedWorkDurationMs} > ${activityLogs.previousValue}`;
const completedWorkTail = sql`${completedWorkDurationMs} - ${activityLogs.previousValue}`;
const isTrackedInterval = sql`((${validPauseDuration}) OR (${validCompletedWorkTail}))`;
const trackedDuration = sql`case when ${validPauseDuration} then ${pauseDuration}
    when ${validCompletedWorkTail} then ${completedWorkTail} else 0 end`;

export function queryProductivityStatsForUser(options: {
    userId: string;
    startIso: string;
    endIso: string;
}): ProductivityStats {
    const range = and(
        eq(activityLogs.userId, options.userId),
        gte(activityLogs.timestamp, options.startIso),
        lt(activityLogs.timestamp, options.endIso)
    );
    const summary = db
        .select({
            totalTimeTracked: sql<number>`coalesce(sum(${trackedDuration}), 0)`,
            sessionCount: sql<number>`coalesce(sum(case when ${isTrackedInterval} then 1 else 0 end), 0)`,
            longestSession: sql<number>`coalesce(max(${trackedDuration}), 0)`,
            pomodoroCompleted: sql<number>`coalesce(sum(case when ${activityLogs.eventType} = 'pomodoro_phase_change'
                and json_extract(${activityLogs.metadata}, '$.fromPhase') = 'work' then 1 else 0 end), 0)`,
        })
        .from(activityLogs)
        .where(range)
        .get();
    const timerRows = db
        .select({
            timerId: activityLogs.timerId,
            duration: sql<number>`sum(${trackedDuration})`,
        })
        .from(activityLogs)
        .where(and(range, isTrackedInterval))
        .groupBy(activityLogs.timerId)
        .all();
    const dayExpression = sql<string>`substr(${activityLogs.timestamp}, 1, 10)`;
    const dayRows = db
        .select({
            day: dayExpression,
            duration: sql<number>`sum(${trackedDuration})`,
        })
        .from(activityLogs)
        .where(and(range, isTrackedInterval))
        .groupBy(dayExpression)
        .all();
    const totalTimeTracked = summary?.totalTimeTracked ?? 0;
    const sessionCount = summary?.sessionCount ?? 0;

    return {
        totalTimeTracked,
        sessionCount,
        averageSessionDuration: sessionCount > 0 ? totalTimeTracked / sessionCount : 0,
        longestSession: summary?.longestSession ?? 0,
        timerBreakdown: Object.fromEntries(timerRows.map((row) => [row.timerId, row.duration])),
        dailyBreakdown: Object.fromEntries(dayRows.map((row) => [row.day, row.duration])),
        pomodoroCompleted: summary?.pomodoroCompleted ?? 0,
    };
}

export interface FocusStatsForToday {
    timeFocusedTodayMs: number;
    sessionsToday: number;
}

export function queryFocusStatsForUser(options: {
    userId: string;
    startIso: string;
    endIso: string;
}): FocusStatsForToday {
    const summary = db
        .select({
            timeFocusedTodayMs: sql<number>`coalesce(sum(${trackedDuration}), 0)`,
            sessionsToday: sql<number>`count(*)`,
        })
        .from(activityLogs)
        .where(
            and(
                eq(activityLogs.userId, options.userId),
                gte(activityLogs.timestamp, options.startIso),
                lt(activityLogs.timestamp, options.endIso),
                isTrackedInterval
            )
        )
        .get();

    return {
        timeFocusedTodayMs: summary?.timeFocusedTodayMs ?? 0,
        sessionsToday: summary?.sessionsToday ?? 0,
    };
}
