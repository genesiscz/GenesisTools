import Foundation
import Observation

/// Every effect with its switch, and what a person's drops taught about one streamer. The editor and the page Looks read it.
@MainActor
@Observable
final class EffectsModel {
    private(set) var rows: ClipsLoad<[ClipsEffect]> = .idle {
        didSet {
            says = Dictionary((rows.value ?? []).map { ($0.id, $0.about.components(separatedBy: ". ")[0].trimmingCharacters(in: CharacterSet(charactersIn: ".")) + ".") }, uniquingKeysWith: { first, _ in first })
            titles = Dictionary((rows.value ?? []).map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
            tints = Dictionary((rows.value ?? []).map { ($0.id, ClipsReason.of(effectGroup: $0.group)) }, uniquingKeysWith: { first, _ in first })
        }
    }
    /// The colour of each effect: the one of its kind.
    private(set) var tints: [String: ClipsReason] = [:]
    private(set) var titles: [String: String] = [:]
    /// What each effect does, in its first sentence.
    private(set) var says: [String: String] = [:]
    /// Whose drops the rows tell about.
    private(set) var streamer: String?
    /// How often an effect was switched since the window opened.
    private(set) var switches = 0

    @ObservationIgnored var tell: (ClipsWindowModel.Notice) -> Void = { _ in }
    @ObservationIgnored private let backend: ClipsBackend
    /// The newest question wins.
    @ObservationIgnored private var turn = 0
    /// Changes that the service has not answered yet, and all of them so far. A list that was read before a change ended
    /// never puts a switch back.
    @ObservationIgnored private var pending = 0
    @ObservationIgnored private var changes = 0
    /// An answer about the streamer on screen was thrown away because a change was on its way, so the list is read again.
    @ObservationIgnored private var missed = false

    init(backend: ClipsBackend) { self.backend = backend }

    // MARK: Reading

    func reload() async { await load(streamer: streamer) }

    func load(streamer next: String?) async {
        streamer = next
        if rows.value == nil { rows = .loading }
        turn += 1
        let asked = turn, known = changes
        do {
            let answer = try await backend.call(ClipsAPI.Effects.self, .init(streamer: next)).effects
            guard asked == turn else { return }
            guard pending == 0 else { return missed = true }
            if known == changes { rows = .loaded(answer) } else { await load(streamer: next) }
        } catch {
            if asked == turn, rows.value == nil { rows = .failed(ClipsService.failure(error, of: "effects.list")) }
        }
    }

    // MARK: Changing

    func effect(_ id: String?) -> ClipsEffect? { rows.value?.first { $0.id == id } }

    /// Never, when it fits, or always. The page shows it at once and goes back when it was not saved.
    func set(_ id: String, comes: ClipsEffect.Comes) {
        guard let row = effect(id), row.comes != nil else { return set(id, on: comes != .never) }
        guard row.comes != comes else { return }
        put(id, on: comes != .never, comes: comes)
        switches += 1
        Task {
            do { try await change(.init(effect: id, comes: comes, streamer: streamer)) } catch {
                put(id, on: row.on, comes: row.comes)
                failed(error)
            }
        }
    }

    func set(_ id: String, on: Bool) {
        guard let row = effect(id), row.on != on else { return }
        put(id, on: on)
        switches += 1
        Task {
            do { try await change(.init(effect: id, on: on, streamer: streamer)) } catch {
                put(id, on: row.on)
                failed(error)
            }
        }
    }

    /// Forgets what the drops taught, for this effect and this streamer.
    func forget(_ id: String, of streamer: String, name: String) {
        Task {
            do {
                try await change(.init(effect: id, streamer: streamer, reset: true))
                switches += 1
                tell(.init(text: "“\(titles[id] ?? ClipsWords.effect(id))” starts anew for \(name)."))
            } catch {
                failed(error)
            }
        }
    }

    /// The answer to the last of several changes holds them all.
    private func change(_ params: ClipsAPI.SetEffects.Params) async throws {
        pending += 1
        changes += 1
        defer {
            pending -= 1
            // It starts after the caller has taken back what was not saved.
            if pending == 0, missed {
                missed = false
                Task { await reload() }
            }
        }
        let answer = try await backend.call(ClipsAPI.SetEffects.self, params).effects
        if params.streamer != streamer { missed = true } else if pending == 1 { (rows, missed) = (.loaded(answer), false) }
    }

    private func put(_ id: String, on: Bool, comes: ClipsEffect.Comes? = nil) {
        guard var all = rows.value, let index = all.firstIndex(where: { $0.id == id }) else { return }
        all[index].on = on
        if all[index].comes != nil { all[index].comes = comes ?? (on ? .fits : .never) }
        rows = .loaded(all)
    }

    private func failed(_ error: Error) {
        let failure = ClipsService.failure(error, of: "effects.set")
        HubPerf.log("clips: effects.set failed: \(failure.detail)")
        tell(.init(text: failure.sentence, isError: true))
    }
}

extension ClipsEffect.Comes {
    var title: String {
        switch self {
        case .never: "Never"
        case .fits: "When it fits"
        case .always: "Always"
        }
    }
}

extension ClipsEffect {
    /// What a person may choose here, in the order of the keys.
    var choices: [Comes] { [.never, .fits] + (mayAlways == true && comes != nil ? [.always] : []) }
    var when: Comes { comes ?? (on ? .fits : .never) }
    var hasLearned: Bool { learned.map { $0.accepted + $0.dropped > 0 } ?? false }
}
