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

enum RequestNoticeSettingsError: Error, CustomStringConvertible {
    case unreadable

    var description: String { "tools genesis-tools config get person printed no config object" }
}

@MainActor
final class RequestNoticeSettingsStore: ObservableObject {
    static let shared = RequestNoticeSettingsStore()

    /// Nil until the first read answered.
    @Published private(set) var grouping: RequestNoticeGrouping?
    @Published private(set) var busy = false
    @Published private(set) var failure: FailureReport?

    nonisolated static let readArgs = ["genesis-tools", "config", "get", "person"]

    func load() {
        run(failure: "The request settings could not be read.", revert: nil) {
            try Self.grouping(in: Self.notification(HubSource.bridge.output(Self.readArgs)))
        }
    }

    /// Reads the stored object again right before the write, so a key another surface changed meanwhile is kept.
    func set(_ grouping: RequestNoticeGrouping) {
        let previous = self.grouping
        self.grouping = grouping
        run(failure: "The change was not saved.", revert: previous) {
            var notification = try Self.notification(HubSource.bridge.output(Self.readArgs))
            notification["grouping"] = grouping.rawValue
            let json = String(decoding: try JSONSerialization.data(withJSONObject: notification), as: UTF8.self)
            _ = try HubSource.bridge.output(["genesis-tools", "config", "set", "person.notification", json])
            return grouping
        }
    }

    nonisolated static func notification(_ data: Data) throws -> [String: Any] {
        guard let area = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw RequestNoticeSettingsError.unreadable
        }
        return area["notification"] as? [String: Any] ?? [:]
    }

    nonisolated static func grouping(in notification: [String: Any]) -> RequestNoticeGrouping {
        (notification["grouping"] as? String).flatMap(RequestNoticeGrouping.init(rawValue:)) ?? .grouped
    }

    private func run(
        failure: String, revert: RequestNoticeGrouping?, _ work: @escaping @Sendable () throws -> RequestNoticeGrouping
    ) {
        busy = true
        Task {
            let result = await Task.detached(priority: .userInitiated) { Result { try work() } }.value
            busy = false
            switch result {
            case .success(let grouping):
                self.grouping = grouping
                self.failure = nil
            case .failure(let error):
                if let revert { self.grouping = revert }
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
                    detail: "Grouped: unanswered requests due to show again within five minutes of each other show as one banner that names the count, and a click opens their list. Separate: one banner per request."
                ) {
                    Picker("Requests that come together", selection: Binding(
                        get: { store.grouping ?? .grouped },
                        set: { store.set($0) }
                    )) {
                        ForEach(RequestNoticeGrouping.allCases) { grouping in
                            Text(grouping.title).tag(grouping)
                        }
                    }
                    .pickerStyle(.menu).labelsHidden().frame(width: 290)
                    .disabled(store.grouping == nil || store.busy)
                    .accessibilityIdentifier("requests.grouping")
                }
                if let failure = store.failure {
                    FailureInline(failure, form: .compact) { store.load() }
                }
            }
        }
        .onAppear { store.load() }
    }
}
