import Foundation

/// The posts by day, as cards of one clip at one minute: the Swift mirror of the area post-plan.
struct ClipsPlan: Decodable, Equatable {
    struct Card: Decodable, Equatable, Identifiable {
        let clipId: String
        let at: String
        let group: ClipsPlanRow.Group
        let usd: Double
        let rows: [ClipsPlanRow]
        var id: String { "\(clipId)@\(at)" }
        var date: Date? { ClipsTime.date(at) }
    }

    struct Day: Decodable, Equatable { let day: String; let cards: [Card] }

    /// Whether a post of this Mac can go out at its time.
    struct Clock: Decodable, Equatable { let daemon: Bool; let armed: Bool; let paused: Bool }

    let days: [Day]
    let clock: Clock

    var cards: [Card] { days.flatMap(\.cards) }
    /// What needs a person, whatever its day.
    var urgent: [Card] { cards.filter { $0.group == .you } }
}

/// A key of a post. The service names the ones that a row has; the words and the method stand here once.
enum ClipsPostAct: String, CaseIterable {
    case signin, now, retry, time, move, cancel, letgo, stop, done, gone, ask, open, again, change

    var title: String {
        switch self {
        case .signin: "Sign in"
        case .now: "Send now"
        case .retry: "Try again"
        case .time, .move: "New time"
        case .cancel: "Cancel"
        case .letgo: "Let it go"
        case .stop: "Stop"
        case .done: "It is out"
        case .gone: "It is not out"
        case .ask: "Ask the site"
        case .open: "Look"
        case .again: "Post again"
        case .change: "Change"
        }
    }

    /// It sends something, so a person looks at the post once more and clicks there.
    var needsLook: Bool { [.now, .retry, .time, .again, .change, .move].contains(self) }
}

extension ClipsAPI {
    enum Plan: ClipsMethod {
        static let name = "post.plan"
        struct Params: Encodable { var from: String?; var to: String? }
        typealias Result = ClipsPlan
    }

    /// Only from his click, so it says so.
    enum CancelPost: ClipsMethod {
        static let name = "post.cancel"
        struct Params: Encodable { let clipId: String; let platform: String; let confirmed = true }
        struct Result: Decodable {}
    }
}
