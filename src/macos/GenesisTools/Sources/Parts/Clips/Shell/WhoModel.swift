import AppKit
import Observation

extension ShellModel {
    /// The Finder opens the folder above and selects all of these. PathOpener takes one path at a time.
    func show(folders: [String]) {
        if folders.count == 1 { return PathOpener.reveal(folders[0]) }
        // lint-rules-ignore: several folders are selected in one window of the Finder
        NSWorkspace.shared.activateFileViewerSelecting(folders.map { URL(fileURLWithPath: $0) })
    }
}

/// The page "Who does what". Nothing that costs is chosen by one click: the price stands in a question first.
@MainActor
@Observable
final class WhoModel {
    /// A choice that waits for a yes.
    struct Asked: Equatable { let job: String; let choice: ClipsWho.Choice }

    private let backend: ClipsBackend
    private(set) var who: ClipsLoad<ClipsWho> = .idle
    private(set) var problem: ClipsFailure?
    var asked: Asked?
    /// Who writes down a whole recording without words (`ClipsWordsSettings`); nil until read, or for an older service.
    private(set) var wholeStream: String?

    init(backend: ClipsBackend) { self.backend = backend }

    func read() async {
        let span = HubPerf.begin("clips.who.read", awaits: true)
        defer { span.end() }
        guard backend.methods.contains(ClipsAPI.WhoGet.name) else { return who = .failed(.newerService("This page")) }
        if who.value == nil { who = .loading }
        if backend.methods.contains(ClipsAPI.WordsSettingsGet.name) {
            wholeStream = (try? await backend.call(ClipsAPI.WordsSettingsGet.self, .init()))?.wholeStream ?? wholeStream
        }
        do { who = .loaded(try await backend.call(ClipsAPI.WhoGet.self, .init())) } catch {
            if who.value == nil { who = .failed(ClipsService.failure(error, of: ClipsAPI.WhoGet.name)) }
        }
    }

    func choose(_ choice: ClipsWho.Choice?, for job: String) {
        if let choice, choice.costs != .free { return asked = Asked(job: job, choice: choice) }
        send { [backend] in try await backend.call(ClipsAPI.WhoSet.self, .init(job: job, choice: choice?.id)) }
    }

    func confirm() {
        guard let asked else { return }
        self.asked = nil
        send { [backend] in try await backend.call(ClipsAPI.WhoSet.self, .init(job: asked.job, choice: asked.choice.id, confirmed: true)) }
    }

    /// Shows the choice at once; a service that refuses it puts the old one back and says why.
    func setWholeStream(_ choice: String) {
        guard let before = wholeStream, before != choice else { return }
        HubMainBusy.measure("clips.who.wholeStream")
        problem = nil
        wholeStream = choice
        Task {
            do {
                wholeStream = try await backend.call(ClipsAPI.WordsSettingsSet.self, .init(wholeStream: choice)).wholeStream
            } catch {
                wholeStream = before
                problem = ClipsService.failure(error, of: ClipsAPI.WordsSettingsSet.name)
            }
        }
    }

    /// Only from the field that a person typed into and the key beside it.
    func limit(_ usd: Double) {
        send { [backend] in try await backend.call(ClipsAPI.WhoLimit.self, .init(usd: usd, confirmed: true)) }
    }

    private func send(_ call: @escaping () async throws -> ClipsWho) {
        HubMainBusy.measure("clips.who.set")
        problem = nil
        Task {
            do {
                let span = HubPerf.begin("clips.who.send", awaits: true)
                defer { span.end() }
                who = .loaded(try await call())
            } catch { problem = ClipsService.failure(error, of: ClipsAPI.WhoSet.name) }
        }
    }

    /// "$0", "$5", "$2.50"
    static func said(_ usd: Double) -> String { "$" + (usd == usd.rounded() ? String(Int(usd)) : String(format: "%.2f", locale: Locale(identifier: "en_US"), usd)) }

    /// What a person typed as an amount: "5", "$5", "2.50". nil for anything else, and never a guess.
    static func dollars(_ typed: String) -> Double? {
        let text = typed.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "$", with: "").replacingOccurrences(of: ",", with: ".")
        guard let amount = Double(text), amount.isFinite, (0...1000).contains(amount) else { return nil }
        return (amount * 100).rounded() / 100
    }
}
