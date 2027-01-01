import GenesisKit
import SwiftUI

// Settings → AI usage → AI accounts: what a person said yes to in the dialog a tool shows before it uses an AI account,
// the accounts of each tool in their turn, and when a use is told. Read and written through the `aiUse` area
// (src/utils/genesis-tools/areas/ai-use.ts); no command and no page gives a yes.

/// The answer of `aiUse.list`, in the shape this page reads.
struct AiConsentList: Codable, Equatable {
    struct Account: Codable, Equatable, Identifiable {
        var id: String
        var name: String
        var provider: String
        /// "plan" or "money".
        var costs: String
        /// "plan" (its plan is expired) or "login" (it needs a new login); nil while it can work.
        var stopped: String?

        var stoppedText: String? {
            switch stopped {
            case "plan": return "Its plan is expired"
            case "login": return "Needs a new login"
            default: return nil
            }
        }
    }

    struct Named: Codable, Equatable, Identifiable {
        var id: String
        var name: String
    }

    struct Use: Codable, Equatable, Identifiable {
        var use: String
        var title: String
        /// "yes", "no", "open", "over" or "never".
        var state: String
        var until: String?
        var howLong: String?
        var accounts: [Named]
        var id: String { use }
    }

    struct Tool: Codable, Equatable, Identifiable {
        var tool: String
        var title: String
        /// The kinds of account the tool can use; nil while the tool has not said.
        var providers: [String]?
        var pool: [Named]
        var uses: [Use]
        var id: String { tool }

        func takes(_ account: Account) -> Bool { providers?.contains(account.provider) ?? true }
    }

    struct Notice: Codable, Equatable {
        /// "each-run", "background" or "off".
        var after: String
    }

    var notice: Notice
    var tools: [Tool]
    var accounts: [Account]
}

enum AiNoticeAfter: String, CaseIterable, Identifiable {
    case eachRun = "each-run", background, off

    var id: String { rawValue }
    var title: String {
        switch self {
        case .eachRun: return "After each run"
        case .background: return "Only for work in the background"
        case .off: return "Never"
        }
    }
}

struct AiAccountsFailure: Error, LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// The page's way to the `aiUse` area; a test passes a fake.
@MainActor
protocol AiAccountsClient {
    func list() async throws -> AiConsentList
    func takeBack(tool: String, use: String?) async throws
    func setPool(tool: String, accounts: [String]) async throws
    func setNotice(_ after: AiNoticeAfter) async throws
}

@MainActor
struct LiveAiAccountsClient: AiAccountsClient {
    var rpc: GenesisToolsRPC = .shared

    /// Each answer is an outcome around the action's own value. A refusal (a change that only a person makes) has no
    /// value and says why in `skipped`.
    private struct Outcome<Value: Decodable>: Decodable {
        struct Skip: Decodable { var reason: String }
        var value: Value?
        var skipped: [Skip]?
        var manual: String?
    }

    private struct Nothing: Decodable {}

    private func value<Value: Decodable>(_ result: some Encodable) throws -> Value {
        let outcome = try JSONDecoder().decode(Outcome<Value>.self, from: JSONEncoder().encode(result))
        if let value = outcome.value { return value }
        throw AiAccountsFailure(message: outcome.skipped?.first?.reason ?? outcome.manual ?? "The service did not answer")
    }

    func list() async throws -> AiConsentList {
        try value(await rpc.aiUse.list(AiUseListParams()))
    }

    func takeBack(tool: String, use: String?) async throws {
        let _: Nothing = try value(await rpc.aiUse.takeBack(AiUseTakeBackParams(tool: tool, use: use)))
    }

    func setPool(tool: String, accounts: [String]) async throws {
        let _: Nothing = try value(await rpc.aiUse.setPool(AiUseSetPoolParams(tool: tool, accounts: accounts)))
    }

    func setNotice(_ after: AiNoticeAfter) async throws {
        guard let wire = AiUseSetNoticeParamsAfter(rawValue: after.rawValue) else {
            throw AiAccountsFailure(message: "This app does not know the choice \(after.rawValue)")
        }
        let _: Nothing = try value(await rpc.aiUse.setNotice(AiUseSetNoticeParams(after: wire)))
    }
}

@MainActor
final class AiAccountsStore: ObservableObject {
    static let shared = AiAccountsStore(client: LiveAiAccountsClient())

    @Published private(set) var list: AiConsentList?
    @Published private(set) var loadError: String?
    /// A change that failed, on its row: "pool:<tool>", "use:<tool>/<use>" or "notice".
    @Published private(set) var rowErrors: [String: String] = [:]
    /// The first read answered, well or not: a snapshot of the page waits for it.
    private(set) var settled = false
    private let client: any AiAccountsClient
    /// Changes go out one after another, and only the last one reads the truth back.
    private var queue: Task<Void, Never>?
    private var changes = 0
    /// Changes that are queued or on their way.
    private var pending = 0
    private var wasRefused = false
    /// The last list that the service itself answered with.
    private var confirmed: AiConsentList?

    init(client: any AiAccountsClient) { self.client = client }

    @discardableResult
    func load() -> Task<Void, Never> {
        Task { await read() }
    }

    private func read() async {
        let started = changes
        do {
            let fresh = try await client.list()
            // An answer that was sent before a change, or while one is on its way, is older than what the page shows.
            if started == changes, pending == 0 {
                list = fresh
                confirmed = fresh
            }
            loadError = nil
        } catch {
            loadError = error.localizedDescription
        }
        settled = true
    }

    /// The accounts as the card lists them: the tool's own in their turn, then the others that the tool can use, and at
    /// the end the ones that cannot work. One in the turn that it cannot use stays listed, so it can be unticked.
    static func rows(of tool: AiConsentList.Tool, accounts: [AiConsentList.Account]) -> [(account: AiConsentList.Account, turn: Int?)] {
        let pool = tool.pool.compactMap { named in accounts.first { $0.id == named.id } }
        let all: [(account: AiConsentList.Account, turn: Int?)] = pool.enumerated().map { ($0.element, $0.offset) }
            + accounts.filter { account in tool.takes(account) && !pool.contains { $0.id == account.id } }.map { ($0, nil) }
        return all.filter { $0.account.stopped == nil } + all.filter { $0.account.stopped != nil }
    }

    /// More than three accounts with an expired plan are one line, as in the dialog. One in the turn keeps its own row.
    static func folded(_ rows: [(account: AiConsentList.Account, turn: Int?)]) -> [AiConsentList.Account] {
        let expired = rows.filter { $0.account.stopped == "plan" && $0.turn == nil }.map(\.account)
        return expired.count > 3 ? expired : []
    }

    static func stateText(_ use: AiConsentList.Use, now: Date = Date()) -> String {
        let until = UsageTime.date(use.until).map { UsageFormat.clock($0, now: now) }
        switch use.state {
        case "yes":
            if use.howLong == "once" { return "Just this once" }
            return until.map { "Until \($0)" } ?? "Always"
        case "no": return until.map { "Not now, until \($0)" } ?? "Not now"
        case "open": return "Asked, waiting for you"
        case "over": return "Over"
        default: return "Never asked"
        }
    }

    @discardableResult
    func setIncluded(_ account: AiConsentList.Account, in tool: String, _ included: Bool) -> Task<Void, Never> {
        changePool(of: tool) { pool in
            pool.removeAll { $0.id == account.id }
            if included { pool.append(.init(id: account.id, name: account.name)) }
        }
    }

    /// Moves an account one step earlier (-1) or later (1) in the turn.
    @discardableResult
    func move(_ account: String, in tool: String, by step: Int) -> Task<Void, Never> {
        changePool(of: tool) { pool in
            guard let index = pool.firstIndex(where: { $0.id == account }), pool.indices.contains(index + step) else { return }
            pool.swapAt(index, index + step)
        }
    }

    private func changePool(of tool: String, _ change: (inout [AiConsentList.Named]) -> Void) -> Task<Void, Never> {
        guard var next = list, let index = next.tools.firstIndex(where: { $0.tool == tool }) else { return Task {} }
        change(&next.tools[index].pool)
        let ids = next.tools[index].pool.map(\.id)
        guard next != list else { return Task {} }
        return apply(next, row: "pool:\(tool)") { try await $0.setPool(tool: tool, accounts: ids) }
    }

    @discardableResult
    func takeBack(tool: String, use: String) -> Task<Void, Never> {
        guard var next = list, let toolIndex = next.tools.firstIndex(where: { $0.tool == tool }),
              let useIndex = next.tools[toolIndex].uses.firstIndex(where: { $0.use == use }) else { return Task {} }
        next.tools[toolIndex].uses[useIndex].state = "never"
        next.tools[toolIndex].uses[useIndex].until = nil
        next.tools[toolIndex].uses[useIndex].accounts = []
        return apply(next, row: "use:\(tool)/\(use)") { try await $0.takeBack(tool: tool, use: use) }
    }

    @discardableResult
    func setNotice(_ after: AiNoticeAfter) -> Task<Void, Never> {
        guard var next = list, next.notice.after != after.rawValue else { return Task {} }
        next.notice.after = after.rawValue
        return apply(next, row: "notice") { try await $0.setNotice(after) }
    }

    /// Shows the change at once. A refused or failed one says so on its row, and the last one of the queue then shows
    /// what the service really has.
    private func apply(_ next: AiConsentList, row: String,
                       _ send: @escaping @MainActor (any AiAccountsClient) async throws -> Void) -> Task<Void, Never> {
        list = next
        rowErrors[row] = nil
        changes += 1
        pending += 1
        let change = changes
        let previous = queue
        let task = Task {
            await previous?.value
            do {
                try await send(client)
            } catch {
                wasRefused = true
                rowErrors[row] = error.localizedDescription
            }
            pending -= 1
            guard change == changes else { return }
            // A snapshot taken before each change would hold values that were only ever on their way.
            if wasRefused { list = confirmed }
            wasRefused = false
            await read()
        }
        queue = task
        return task
    }
}

@MainActor
enum AiAccountsSettingsPage {
    static func page(store: AiAccountsStore? = nil) -> NativeSettingsPage {
        let store = store ?? .shared
        return NativeSettingsPage(
            id: UsageSettingsPages.accountsPageID, title: "AI accounts", symbol: "person.badge.key", tint: .mint,
            subtitle: "Which tool may use which AI account, for how long, and when a use is told."
        ) {
            AiAccountsSettingsView(store: store)
        }
    }
}

struct AiAccountsSettingsView: View {
    @ObservedObject var store: AiAccountsStore

    static let nothingAsked = "No tool has asked for an AI account yet. A tool asks the first time it needs one."

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            if let error = store.loadError {
                NativeSettingsCard {
                    FailureInline(message: error, outcome: "The AI accounts could not be read", action: "Read the AI accounts",
                                  area: "settings", identifier: "aiAccounts.failure") { store.load() }
                }
            }
            if let list = store.list {
                if list.tools.isEmpty {
                    NativeSettingsCard {
                        Text(Self.nothingAsked).font(.system(size: 12)).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                ForEach(list.tools) { tool in toolCard(tool, accounts: list.accounts) }
                noticeCard(list.notice.after)
            } else if store.loadError == nil {
                NativeSettingsCard {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Reading the AI accounts…").font(.system(size: 12)).foregroundStyle(.secondary)
                    }
                }
            }
        }
        .onAppear { store.load() }
    }

    private func toolCard(_ tool: AiConsentList.Tool, accounts: [AiConsentList.Account]) -> some View {
        let all = AiAccountsStore.rows(of: tool, accounts: accounts)
        let folded = AiAccountsStore.folded(all)
        let rows = all.filter { row in !folded.contains { $0.id == row.account.id } }
        return NativeSettingsCard(tool.title, subtitle: "The ticked accounts are used in turn: the first until its limit, then the next.") {
            ForEach(rows, id: \.account.id) { row in
                HStack(spacing: 8) {
                    Toggle(isOn: Binding(get: { row.turn != nil }, set: { store.setIncluded(row.account, in: tool.tool, $0) })) {
                        HStack(spacing: 6) {
                            AIProviderGlyph(meta: AIProviders.meta(for: row.account.provider), size: 13)
                            Text(verbatim: row.account.name).font(.system(size: 12))
                            if row.account.costs == "money" {
                                Text("costs money").font(.system(size: 10.5)).foregroundStyle(.orange)
                            }
                            if let stopped = row.account.stoppedText {
                                Text(verbatim: stopped).font(.system(size: 10.5)).foregroundStyle(.secondary)
                            }
                            if !tool.takes(row.account) {
                                Text(verbatim: "\(tool.title) cannot use this kind")
                                    .font(.system(size: 10.5)).foregroundStyle(.secondary)
                            }
                        }
                    }
                    .toggleStyle(.checkbox)
                    // One that cannot work cannot be ticked; a ticked one can still be unticked.
                    .disabled(row.account.stopped != nil && row.turn == nil)
                    .accessibilityIdentifier("aiAccounts.\(tool.tool).account.\(row.account.id)")
                    Spacer(minLength: 0)
                    if let turn = row.turn, tool.takes(row.account), row.account.stopped == nil {
                        IconButton(systemName: "chevron.up", tooltip: "Move \(row.account.name) earlier in the turn") {
                            store.move(row.account.id, in: tool.tool, by: -1)
                        }
                        .disabled(turn == 0)
                        IconButton(systemName: "chevron.down", tooltip: "Move \(row.account.name) later in the turn") {
                            store.move(row.account.id, in: tool.tool, by: 1)
                        }
                        .disabled(turn == tool.pool.count - 1)
                    }
                }
            }
            if !folded.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(folded.count) accounts with an expired plan").font(.system(size: 12))
                    Text(verbatim: folded.map(\.name).joined(separator: ", "))
                        .font(.system(size: 10.5))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("aiAccounts.\(tool.tool).expired")
            }
            errorLine("pool:\(tool.tool)")
            ForEach(tool.uses) { use in
                Divider()
                NativeSettingsRow(use.title, detail: detail(use)) {
                    if use.state == "yes" || use.state == "no" {
                        Button("Take back") { store.takeBack(tool: tool.tool, use: use.use) }
                            .buttonStyle(.bordered).nativeSettingsPointer()
                            .accessibilityIdentifier("aiAccounts.\(tool.tool).\(use.use).takeBack")
                    }
                }
                errorLine("use:\(tool.tool)/\(use.use)")
            }
        }
    }

    private func detail(_ use: AiConsentList.Use) -> String {
        let state = AiAccountsStore.stateText(use)
        guard !use.accounts.isEmpty else { return state }
        return "\(state): \(use.accounts.map(\.name).joined(separator: ", "))"
    }

    private func noticeCard(_ after: String) -> some View {
        NativeSettingsCard("Notification", subtitle: "What a tool used is told in a notification; a click on it opens the usage.") {
            NativeSettingsRow("Tell me", detail: "Every use stays in the usage window, told or not.") {
                Picker("Tell me", selection: Binding(
                    get: { AiNoticeAfter(rawValue: after) ?? .eachRun },
                    set: { store.setNotice($0) }
                )) {
                    ForEach(AiNoticeAfter.allCases) { Text($0.title).tag($0) }
                }
                .labelsHidden()
                .frame(width: 250, alignment: .trailing)
                .accessibilityIdentifier("aiAccounts.notice")
            }
            errorLine("notice")
        }
    }

    @ViewBuilder
    private func errorLine(_ row: String) -> some View {
        if let error = store.rowErrors[row] {
            FailureInline(message: error, outcome: "The change was not saved", action: "Change the AI accounts",
                          area: "settings", identifier: "aiAccounts.error.\(row)")
        }
    }
}
