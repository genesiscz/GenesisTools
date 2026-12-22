import GenesisKit
import SwiftUI

// Settings → Notifications → Requests: how the banners of person requests show (an agent asks you to review or confirm
// something; src/utils/genesis-tools/areas/person/). Reads `tools genesis-tools config get person` and writes the whole
// `person.notification` object back through `tools genesis-tools config set`, which hands it to the running service, so
// its next notice pass uses the change. The other keys of that object stay as they are.

@MainActor
enum RequestNoticeSettingsPage {
    static let pageID = "notifications.requests"

    static func page(store: RequestNoticeSettingsStore = .shared) -> NativeSettingsPage {
        NativeSettingsPage(
            id: pageID, title: "Requests", symbol: "person.crop.circle.badge.questionmark", tint: .orange,
            subtitle: "Banners for what an agent asks you to review or confirm."
        ) {
            RequestNoticeSettingsView(store: store)
        }
    }
}

/// `person.notification.grouping` (src/utils/genesis-tools/areas/person/deliveries.ts).
enum RequestNoticeGrouping: String, CaseIterable, Identifiable {
    case grouped
    case separate

    var id: String { rawValue }

    var title: String {
        switch self {
        case .grouped: "One banner for requests that come together"
        case .separate: "One banner per request"
        }
    }
}

/// What the page shows of `person.notification`. A key the stored object lacks reads as the default of
/// `personConfigSchema` (src/utils/genesis-tools/areas/person/deliveries.ts).
struct RequestNoticeValues: Equatable, Sendable {
    var grouping: RequestNoticeGrouping
    /// `repeatTimes`: how many times an unanswered request's banner shows again; 0 shows it once.
    var repeatTimes: Int
    /// `repeatAfterMinutes`: the wait before a banner shows again; 0 turns the repeats off. The page only names it.
    var repeatAfterMinutes: Double

    init(grouping: RequestNoticeGrouping = .grouped, repeatTimes: Int = 2, repeatAfterMinutes: Double = 30) {
        self.grouping = grouping
        self.repeatTimes = repeatTimes
        self.repeatAfterMinutes = repeatAfterMinutes
    }

    init(notification: [String: Any]) {
        self.init()
        if let grouping = (notification["grouping"] as? String).flatMap(RequestNoticeGrouping.init(rawValue:)) {
            self.grouping = grouping
        }
        if let times = notification["repeatTimes"] as? NSNumber { repeatTimes = times.intValue }
        if let minutes = notification["repeatAfterMinutes"] as? NSNumber { repeatAfterMinutes = minutes.doubleValue }
    }
}

enum RequestNoticeSettingsError: Error, CustomStringConvertible {
    case unreadable

    var description: String { "tools genesis-tools config get person printed no config object" }
}

@MainActor
final class RequestNoticeSettingsStore: ObservableObject {
    static let shared = RequestNoticeSettingsStore()

    /// The counts the page offers for `repeatTimes`; the config itself takes any count.
    static let repeatTimesRange = 0..<100

    /// Nil until the first read answered.
    @Published private(set) var values: RequestNoticeValues?
    /// True until the newest read or write ends.
    @Published private(set) var busy = false
    @Published private(set) var failure: FailureReport?
    /// The newest read or write. One that a later one replaced applies nothing when it ends: an older read that
    /// answered last put the old grouping back into the picker.
    private var generation = 0
    /// Writes that have not ended.
    private var writes = 0
    /// Runs `tools <args>` and returns its stdout; a test passes a fake.
    private let output: @Sendable ([String]) throws -> Data

    nonisolated static let readArgs = ["genesis-tools", "config", "get", "person"]

    init(output: @escaping @Sendable ([String]) throws -> Data = { try HubSource.bridge.output($0) }) {
        self.output = output
    }

    /// Does nothing while a write runs: the write ends with the whole stored object, and a read that starts before it
    /// has landed would put the old value back and hide a write that failed.
    func load() {
        guard writes == 0 else { return }
        let output = output
        run(failure: "The request settings could not be read.", revert: nil) {
            try RequestNoticeValues(notification: Self.notification(output(Self.readArgs)))
        }
    }

    func set(_ grouping: RequestNoticeGrouping) {
        write(key: "grouping", value: grouping.rawValue) { $0.grouping = grouping }
    }

    func set(repeatTimes: Int) {
        write(key: "repeatTimes", value: repeatTimes) { $0.repeatTimes = repeatTimes }
    }

    /// Reads the stored object again right before the write, so a key another surface changed meanwhile is kept.
    private func write(key: String, value: any Sendable, change: (inout RequestNoticeValues) -> Void) {
        let previous = values
        if var next = values {
            change(&next)
            values = next
        }
        let output = output
        writes += 1
        run(failure: "The change was not saved.", revert: previous, ended: { [weak self] in self?.writes -= 1 }) {
            var notification = try Self.notification(output(Self.readArgs))
            notification[key] = value
            let json = String(decoding: try JSONSerialization.data(withJSONObject: notification), as: UTF8.self)
            _ = try output(["genesis-tools", "config", "set", "person.notification", json])
            return RequestNoticeValues(notification: notification)
        }
    }

    nonisolated static func notification(_ data: Data) throws -> [String: Any] {
        guard let area = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw RequestNoticeSettingsError.unreadable
        }
        return area["notification"] as? [String: Any] ?? [:]
    }

    private func run(
        failure: String, revert: RequestNoticeValues?, ended: @escaping @MainActor () -> Void = {},
        _ work: @escaping @Sendable () throws -> RequestNoticeValues
    ) {
        generation += 1
        let mine = generation
        busy = true
        Task {
            let result = await Task.detached(priority: .userInitiated) { Result { try work() } }.value
            ended()
            // A later read or write owns the page now; this one's value, failure and revert are stale.
            guard mine == generation else { return }
            busy = false
            switch result {
            case .success(let values):
                self.values = values
                self.failure = nil
            case .failure(let error):
                if let revert { self.values = revert }
                self.failure = FailureReport.toolsCall(error, outcome: failure, action: "request notification settings")
            }
        }
    }
}

@MainActor
struct RequestNoticeSettingsView: View {
    @ObservedObject var store: RequestNoticeSettingsStore

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            NativeSettingsCard(
                "Banners",
                subtitle: "An agent batch can ask about many things at once, for example 16 meetings to review."
            ) {
                NativeSettingsRow(
                    "Requests that come together",
                    detail: "Grouped: requests posted or due to show again within five minutes of each other show as one banner that names the count, and a click opens their list. Separate: one banner per request."
                ) {
                    Picker("Requests that come together", selection: Binding(
                        get: { store.values?.grouping ?? .grouped },
                        set: { store.set($0) }
                    )) {
                        ForEach(RequestNoticeGrouping.allCases) { grouping in
                            Text(grouping.title).tag(grouping)
                        }
                    }
                    .pickerStyle(.menu).labelsHidden().frame(width: 290)
                    .disabled(store.values == nil || store.busy)
                    .accessibilityIdentifier("requests.grouping")
                }
                Divider()
                NativeSettingsRow("Show again", detail: Self.repeatDetail(store.values ?? RequestNoticeValues())) {
                    NativeSettingsNumberPicker(
                        "Show again", range: RequestNoticeSettingsStore.repeatTimesRange,
                        identifier: "requests.repeatTimes", suffix: .counted("time"),
                        value: Binding(get: { store.values?.repeatTimes ?? 2 }, set: { store.set(repeatTimes: $0) }))
                        .disabled(store.values == nil || store.busy)
                }
                if let failure = store.failure {
                    FailureInline(failure, form: .compact) { store.load() }
                }
            }
        }
        .onAppear { store.load() }
    }

    nonisolated static func repeatDetail(_ values: RequestNoticeValues) -> String {
        let minutes = values.repeatAfterMinutes
        guard minutes > 0 else {
            return "Repeats are off: person.notification.repeatAfterMinutes is 0, so each banner shows once."
        }
        let number = minutes.rounded() == minutes ? String(Int(minutes)) : String(minutes)
        return "An unanswered request shows its banner again \(number) minute\(minutes == 1 ? "" : "s") after the last one, at most this many times. 0 shows each banner once."
    }
}
