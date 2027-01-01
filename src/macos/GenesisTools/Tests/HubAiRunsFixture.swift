import Foundation
@testable import GenesisKit

/// An invented `work.aiUsage` answer: seven days, four sources, three accounts.
enum HubAiRunsFixture {
    static func sum(calls: Int, failed: Int = 0, tokens: Double, list: Double = 0, paid: Double = 0, unpriced: Int = 0,
                    ms: Double = 0, timed: Int = 0) -> [String: Any] {
        ["calls": calls, "failed": failed, "unpriced": unpriced, "ms": ms, "timed": timed, "listUsd": list, "paidUsd": paid,
         "tokens": ["input": tokens * 0.2, "output": tokens * 0.1, "cacheRead": tokens * 0.6, "cacheWrite": tokens * 0.1]]
    }

    static func run(id: String, at: String, source: String, about: String, account: String, model: String,
                    outcome: String = "done", why: String? = nil, items: Int = 0, session: Bool = false,
                    startedBy: String? = nil, reads: String? = nil, usage: [String: Any]) -> [String: Any] {
        var row: [String: Any] = [
            "id": id, "at": at, "endedAt": at, "source": source, "about": about, "accounts": [account], "models": [model],
            "outcome": outcome, "why": why ?? NSNull(), "itemCount": items,
            "startedBy": startedBy ?? NSNull(), "reads": reads ?? NSNull(),
            "items": (0..<min(items, 12)).map { index -> [String: Any] in
                var item: [String: Any] = [
                    "id": "w_\(id)\(index)", "project": "work", "state": "open",
                    "title": ["Reply to the venue", "Fix the login page", "Book the room", "Write the summary"][index % 4],
                ]
                if index == 2 {
                    item["state"] = "spotted"
                    item["unaccepted"] = true
                }
                return item
            },
            "session": session ? ["id": "5e55-\(id)", "harness": "claude", "title": "Login page"] as Any : NSNull(),
        ]
        row.merge(usage) { first, _ in first }
        return row
    }

    static func cells() -> [[String: Any]] {
        var cells: [[String: Any]] = []
        let days = ["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-28", "2026-03-01", "2026-03-02"]
        for (index, day) in days.enumerated() {
            let size = Double(index + 2)
            func cell(_ source: String, _ account: String, _ model: String, _ runs: Int, _ usage: [String: Any]) {
                let counts = ["all": runs, "account": runs, "model": runs, "both": runs]
                var row: [String: Any] = ["t": day, "source": source, "account": account, "model": model, "runs": counts]
                row.merge(usage) { first, _ in first }
                cells.append(row)
            }
            cell("mail", "acc_work", "claude-haiku", 4, sum(calls: 8, tokens: 40_000 * size, list: 0.04 * size, ms: 9000 * size, timed: 8))
            cell("claude", "acc_work", "claude-opus", 2,
                 sum(calls: 30, tokens: 900_000 * size, list: 1.1 * size, ms: 600_000 * size, timed: 30))
            cell("ask", "acc_home", "gpt-mini", 3, sum(calls: 3, failed: index == 3 ? 1 : 0, tokens: 12_000 * size,
                                                      list: 0.01 * size, unpriced: index == 1 ? 1 : 0))
            if index > 2 {
                cell("clips", "acc_video", "video-one", 1, sum(calls: 2, tokens: 3000, paid: 0.35, ms: 40000, timed: 2))
            }
        }
        return cells
    }

    static func data(next: String? = "page2", pauses: Bool = true) -> [String: Any] {
        [
            "window": ["from": "2026-02-24T00:00:00.000Z", "to": "2026-03-02T15:00:00.000Z", "tz": "Europe/Prague",
                       "label": "Last 7 days", "grain": "day",
                       "buckets": ["2026-02-24", "2026-02-25", "2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01",
                                   "2026-03-02"]],
            "pauses": pauses ? [
                ["integration": "mail", "label": "Mail", "outcome": "blocked", "since": "2026-03-02T08:00:00.000Z",
                 "lastRead": "2026-03-02T07:40:00.000Z", "why": "The mail account asked to sign in again.",
                 "fix": ["sentence": "Sign in, then read again.", "command": "tools work intake-run --integration mail --force",
                         "reads": true]],
                ["integration": "chats", "label": "Chats", "outcome": "failed", "since": "2026-03-01T12:00:00.000Z",
                 "lastRead": NSNull(), "why": "The chat export was not found.",
                 "fix": ["sentence": "Export the chats again.", "command": "tools work intake-run --integration chats", "reads": false]],
            ] : [],
            "held": pauses ? [["integration": "meetings", "label": "Meetings", "until": "2026-03-02T17:14:00.000Z"]] : [],
            "sources": [
                ["id": "mail", "kind": "integration", "title": "Mail"], ["id": "claude", "kind": "agent", "title": "Claude"],
                ["id": "ask", "kind": "answer", "title": "Ask"], ["id": "clips", "kind": "tool", "title": "Clips"],
            ],
            "accounts": [
                ["id": "acc_work", "name": "work", "provider": "anthropic-sub", "costs": "plan"],
                ["id": "acc_home", "name": "personal", "provider": "openai-sub", "costs": "plan"],
                ["id": "acc_video", "name": "cloud video", "provider": "openai", "costs": "money"],
            ],
            "cells": cells(),
            "runs": [
                run(id: "r1", at: "2026-03-02T14:00:00.000Z", source: "claude",
                    about: "It fixed the login page and wrote a test for it.", account: "acc_work", model: "claude-opus",
                    outcome: "running", items: 5, session: true,
                    usage: sum(calls: 41, tokens: 2_400_000, list: 3.1, ms: 900_000, timed: 41)),
                run(id: "r2", at: "2026-03-02T09:10:00.000Z", source: "mail",
                    about: "It read 12 new mails and made a task from one.", account: "acc_work", model: "claude-haiku",
                    items: 1, startedBy: "The task work-intake of this Mac, every 30 minutes", reads: "12 mails",
                    usage: sum(calls: 3, tokens: 21_000, list: 0.02, ms: 4200, timed: 3)),
                run(id: "r3", at: "2026-03-01T18:30:00.000Z", source: "ask", about: "What is still open for the spring event?",
                    account: "acc_home", model: "gpt-mini", outcome: "failed", why: "The account had no quota left.",
                    startedBy: "You, in the hub, page Ask", reads: "3 notes, 2 mails", usage: sum(calls: 1, failed: 1, tokens: 900, unpriced: 1)),
                run(id: "r4", at: "2026-03-01T07:05:00.000Z", source: "clips", about: "It made the narration of a short video.",
                    account: "acc_video", model: "video-one", outcome: "waits", why: "It waits for your yes to pay.",
                    usage: sum(calls: 2, tokens: 3000, paid: 0.35, ms: 41000, timed: 2)),
            ],
            "matching": 9,
            "next": next ?? NSNull(),
            "notes": ["An agent's tokens are everything its session used on that day, also for other things."],
        ]
    }

    static func decode(_ data: [String: Any]) throws -> AiUsageData {
        try JSONDecoder().decode(AiUsageData.self, from: JSONSerialization.data(withJSONObject: data))
    }

    static func secondPage() throws -> AiUsageData {
        var value = data(next: nil)
        value["runs"] = [run(id: "r5", at: "2026-02-26T10:00:00.000Z", source: "mail", about: "It read the older mails.",
                             account: "acc_work", model: "claude-haiku", usage: sum(calls: 1, tokens: 500, list: 0.001))]
        return try decode(value)
    }
}
