// How long an allow of "this program" may be remembered. One list for every window the app fills itself (the vault key,
// the account gate); the question about an AI account gets the same list from the CLI (`HOW_LONG` in
// src/utils/ai/consent/types.ts). src/utils/ai/consent/spans.test.ts reads this file and fails when the two differ,
// so keep one `case` per line.

import Foundation
import GenesisKitBase

enum ApprovalSpan: String, CaseIterable {
    case once
    case hour1 = "1h"
    case hour2 = "2h"
    case hour4 = "4h"
    case hour8 = "8h"
    case today
    case day1 = "1d"
    case day3 = "3d"
    case day7 = "7d"
    case day30 = "30d"
    case always

    var title: String {
        switch self {
        case .once: return "Just this once"
        case .hour1: return "For 1 hour"
        case .hour2: return "For 2 hours"
        case .hour4: return "For 4 hours"
        case .hour8: return "For 8 hours"
        case .today: return "Today until midnight"
        case .day1: return "For 1 day"
        case .day3: return "For 3 days"
        case .day7: return "For 7 days"
        case .day30: return "For 30 days"
        case .always: return "Always"
        }
    }

    /// 0 is "once", nil is "always". "Today" has no fixed length: the choice counts it when it is answered, and the
    /// number here is only the most it can be.
    var seconds: Int? {
        switch self {
        case .once: return 0
        case .hour1: return 3_600
        case .hour2: return 2 * 3_600
        case .hour4: return 4 * 3_600
        case .hour8: return 8 * 3_600
        case .today, .day1: return 86_400
        case .day3: return 3 * 86_400
        case .day7: return 7 * 86_400
        case .day30: return 30 * 86_400
        case .always: return nil
        }
    }

    func choice(title: String? = nil) -> ApprovalRemember {
        ApprovalRemember(seconds: seconds, title: title ?? self.title, endsAtMidnight: self == .today)
    }
}
