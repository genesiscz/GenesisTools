import GenesisKit
import SwiftUI

// Settings → AI usage → AI accounts, the card "Rented GPU": the company, the money of this month against the limit, and
// set up and take away. Read and written through the `gpu` area (src/utils/genesis-tools/areas/gpu.ts). Reading it asks
// nothing of a server that runs a model, so it never wakes a GPU.

/// The answer of `gpu.card`, in the shape this card reads.
struct RentedGpuState: Decodable, Equatable {
    struct Missing: Decodable, Equatable {
        let name: String
        let install: String
    }

    struct Busy: Decodable, Equatable {
        var words: String
        var share: Double?
    }

    let title: String
    let company: String
    let site: String
    let budget: String
    /// "not-set-up", "asleep", "starts", "awake" or "limit".
    let state: String
    let words: String
    let usedUsd: Double?
    var limitUsd: Double?
    let accounts: [String]
    let missing: Missing?
    let help: String?
    /// Set when the deployed program is not the one of this tool.
    var outdated: String?
    var busy: Busy?

    var isSetUp: Bool { state != "not-set-up" }
}

@MainActor
protocol RentedGpuClient {
    func card() async throws -> RentedGpuState
    func setUp(account: String, limitUsd: Double) async throws
    /// With the account and the limit of the set-up before.
    func setUpAgain() async throws
    func stop() async throws
    func setLimit(_ usd: Double) async throws
    func remove() async throws
    /// Runs until the connection ends.
    func listen(changed: @escaping @MainActor () async -> Void, progress: @escaping @MainActor (RentedGpuState.Busy) -> Void) async
}

@MainActor
struct LiveRentedGpuClient: RentedGpuClient {
    var rpc: GenesisToolsRPC = .shared

    private struct Nothing: Decodable {}

    func card() async throws -> RentedGpuState { try AreaAnswer.value(await rpc.gpu.card(GpuCardParams())) }

    func setUp(account: String, limitUsd: Double) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.gpu.setUp(GpuSetUpParams(account: account, monthLimitUsd: limitUsd)))
    }

    func setUpAgain() async throws { let _: Nothing = try AreaAnswer.value(await rpc.gpu.setUpAgain(GpuSetUpAgainParams())) }

    func stop() async throws { let _: Nothing = try AreaAnswer.value(await rpc.gpu.stop(GpuStopParams())) }

    func setLimit(_ usd: Double) async throws { let _: Nothing = try AreaAnswer.value(await rpc.gpu.setLimit(GpuSetLimitParams(usd: usd))) }

    func remove() async throws { let _: Nothing = try AreaAnswer.value(await rpc.gpu.remove(GpuRemoveParams())) }

    func listen(changed: @escaping @MainActor () async -> Void, progress: @escaping @MainActor (RentedGpuState.Busy) -> Void) async {
        async let changes: Void = hearChanges(changed)
        async let steps: Void = hearProgress(progress)
        _ = await (changes, steps)
    }

    private func hearChanges(_ changed: @MainActor () async -> Void) async {
        do { for try await _ in rpc.events.gpuChanged { await changed() } } catch { HubPerf.log("gpu.changed ended: \(error.localizedDescription)") }
    }

    private func hearProgress(_ progress: @MainActor (RentedGpuState.Busy) -> Void) async {
        do {
            for try await event in rpc.events.gpuProgress { progress(.init(words: event.payload.words, share: event.payload.share)) }
        } catch { HubPerf.log("gpu.progress ended: \(error.localizedDescription)") }
    }
}

@MainActor
final class RentedGpuStore: ObservableObject {
    static let shared = RentedGpuStore(client: LiveRentedGpuClient())

    @Published private(set) var card: RentedGpuState?
    @Published private(set) var loadError: String?
    /// An action that failed, or was stopped.
    @Published private(set) var actionError: String?
    /// This page waits for a set-up.
    @Published private(set) var isSettingUp = false
    @Published private(set) var isBusy = false
    @Published var account = ""
    /// The limit that he picked here, in cents; zero until he did.
    @Published private(set) var limitCents = 0
    private var reads = 0
    /// The first read answered, well or not: a snapshot of the page waits for it.
    private(set) var settled = false
    private let client: any RentedGpuClient
    private var listening: Task<Void, Never>?

    init(client: any RentedGpuClient) { self.client = client }

    func load() -> Task<Void, Never> {
        Task { await read() }
    }

    func listen() {
        guard listening == nil else { return }
        listening = Task {
            await client.listen(changed: { [weak self] in await self?.read() }, progress: { [weak self] now in self?.card?.busy = now })
            listening = nil
        }
    }

    func read() async {
        reads += 1
        let mine = reads
        do {
            let fresh = try await client.card()
            // A later read was asked meanwhile, and an older answer must not put a number back.
            guard mine == reads else { return }
            card = fresh
            loadError = nil
            if account.isEmpty { account = fresh.accounts.first ?? "" }
        } catch {
            guard mine == reads else { return }
            loadError = error.localizedDescription
        }
        settled = true
    }

    static func cents(_ usd: Double) -> Int { Int((usd * 100).rounded()) }

    /// What the limit field shows: the limit of the set-up, or before one what he picked.
    var shownLimitCents: Int { card?.limitUsd.map(Self.cents) ?? limitCents }

    static func dollars(_ usd: Double) -> String { String(format: "%.2f", usd) }

    static func moneyWords(_ card: RentedGpuState) -> String? {
        guard let used = card.usedUsd, let limit = card.limitUsd else { return nil }
        return "$\(dollars(used)) of $\(dollars(limit)) used this month, as this Mac counts it."
    }

    var canSetUp: Bool { !account.trimmingCharacters(in: .whitespaces).isEmpty && limitCents > 0 && !isSettingUp && card?.missing == nil }

    func setUp() async {
        guard canSetUp else { return }
        let limit = Double(limitCents) / 100
        isSettingUp = true
        defer { isSettingUp = false }
        await act { try await self.client.setUp(account: self.account.trimmingCharacters(in: .whitespaces), limitUsd: limit) }
    }

    func setUpAgain() async {
        guard card?.isSetUp == true, !isSettingUp else { return }
        isSettingUp = true
        defer { isSettingUp = false }
        await act { try await self.client.setUpAgain() }
    }

    func stop() async {
        do { try await client.stop() } catch { actionError = error.localizedDescription }
    }

    /// One committed value of the number field. After the set-up it is saved at once, as every number of the settings is.
    func pickLimit(_ cents: Int) async {
        guard cents > 0 else { return }
        limitCents = cents
        guard card?.isSetUp == true else { return }
        await act { try await self.client.setLimit(Double(cents) / 100) }
    }

    func remove() async {
        await act { try await self.client.remove() }
    }

    private func act(_ change: @escaping () async throws -> Void) async {
        (isBusy, actionError) = (true, nil)
        defer { isBusy = false }
        do { try await change() } catch { actionError = error.localizedDescription }
        await read()
    }
}

struct RentedGpuCard: View {
    @ObservedObject var store: RentedGpuStore
    @State private var asksToRemove = false

    var body: some View {
        NativeSettingsCard("Rented GPU", subtitle: "A copy of an exact voice can speak on a graphics card that a company rents by the second.") {
            if let error = store.loadError {
                FailureInline(message: error, outcome: "The rented GPU could not be read", action: "Read the rented GPU",
                              area: "settings", identifier: "rentedGpu.failure") { Task { await store.read() } }
            }
            if let card = store.card {
                content(card)
            } else if store.loadError == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Reading the rented GPU…").font(.system(size: 12)).foregroundStyle(.secondary)
                }
            }
            if let error = store.actionError {
                FailureInline(message: error, outcome: "It was not done", action: "Change the rented GPU",
                              area: "settings", identifier: "rentedGpu.actionFailure")
            }
        }
        .onAppear {
            _ = store.load()
            store.listen()
        }
        .confirmationDialog("Remove everything at \(store.card?.company ?? "the company")?", isPresented: $asksToRemove) {
            Button("Remove it", role: .destructive) { Task { await store.remove() } }
        } message: {
            Text("The model and its app at the company go. The account and its key stay, and the voice copies stay on this Mac. They speak again after a new set-up.")
        }
    }

    @ViewBuilder private func content(_ card: RentedGpuState) -> some View {
        NativeSettingsRow("Company", detail: "\(card.title) at \(card.company) (\(card.site))") {
            Text(verbatim: card.isSetUp ? "Set up" : "Not set up").font(.system(size: 12)).foregroundStyle(.secondary)
        }
        Text(verbatim: RentedGpuStore.moneyWords(card) ?? card.budget)
            .font(.system(size: 12)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        if card.isSetUp {
            Text(verbatim: card.words).font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
        }
        if let help = card.help {
            Label {
                Text(verbatim: help).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            } icon: {
                Image(systemName: card.missing == nil ? "info.circle" : "exclamationmark.triangle.fill")
            }
            .font(.system(size: 12))
        }
        if let busy = card.busy ?? (store.isSettingUp ? .init(words: "Setting up", share: nil) : nil) {
            HStack(spacing: 8) {
                if let share = busy.share { ProgressView(value: share).frame(width: 120) } else { ProgressView().controlSize(.small) }
                Text(verbatim: busy.words).font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(2)
                Spacer(minLength: 0)
                Button("Stop") { Task { await store.stop() } }.buttonStyle(.bordered).nativeSettingsPointer()
                    .accessibilityIdentifier("rentedGpu.stop")
            }
        } else {
            limitRow(card)
            if card.isSetUp, let outdated = card.outdated {
                Label(outdated, systemImage: "arrow.triangle.2.circlepath")
                    .font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
                Button("Set up again") { Task { await store.setUpAgain() } }
                    .buttonStyle(.bordered).nativeSettingsPointer().disabled(store.isBusy || card.missing != nil)
                    .accessibilityIdentifier("rentedGpu.setUpAgain")
            }
            if card.isSetUp {
                Button("Remove everything at \(card.company)…") { asksToRemove = true }
                    .buttonStyle(.bordered).nativeSettingsPointer().disabled(store.isBusy)
                    .accessibilityIdentifier("rentedGpu.remove")
            } else {
                setUpRows(card)
            }
        }
    }

    private func limitRow(_ card: RentedGpuState) -> some View {
        NativeSettingsRow("Limit of the month", detail: "In dollars. The GPU never starts when a start could pass it.") {
            KitNumberField("Limit of the month in dollars",
                           value: Binding(get: { store.shownLimitCents }, set: { cents in Task { await store.pickLimit(cents) } }),
                           // Zero is "not picked yet", which only a GPU that is not set up can have.
                           in: (card.isSetUp ? 1 : 0)...10_000_000, step: 100, prefix: .text("$"),
                           identifier: "rentedGpu.limit", minWidth: 136, fractionDigits: 2)
                .disabled(store.isBusy)
        }
    }

    @ViewBuilder private func setUpRows(_ card: RentedGpuState) -> some View {
        NativeSettingsRow("\(card.company) account", detail: "An account of this name is made when there is none.") {
            TextField("Name", text: $store.account).frame(width: 160).accessibilityLabel("\(card.company) account")
                .accessibilityIdentifier("rentedGpu.account")
        }
        Button(store.limitCents > 0 ? "Set up with a limit of $\(RentedGpuStore.dollars(Double(store.limitCents) / 100))" : "Set up the rented GPU") {
            // A click does not end the editing of the number field, so a number that is typed and not entered is taken first.
            NSApp.keyWindow?.makeFirstResponder(nil)
            Task {
                try? await Task.sleep(for: .milliseconds(50))
                await store.setUp()
            }
        }
            .buttonStyle(.borderedProminent).nativeSettingsPointer().disabled(!store.canSetUp)
            .accessibilityIdentifier("rentedGpu.setUp")
    }
}
