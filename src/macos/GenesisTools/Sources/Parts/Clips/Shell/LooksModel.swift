import Foundation
import Observation

/// The page Looks: which effects may come by themselves, and what each one starts with.
@MainActor
@Observable
final class LooksModel {
    enum Tab: String, CaseIterable { case captions = "Captions", effects = "Effects", layouts = "Layouts", sounds = "Sounds" }

    private let backend: ClipsBackend
    let effects: EffectsModel
    let start: StartModel
    let learned: LearnedModel
    /// The chosen effect on the clip of the stage.
    let seen: EffectSeen
    let bare: BareStills
    var tab = Tab.captions { didSet { if tab != oldValue { HubMainBusy.measure("clips.looks.tab") } } }
    var group: String?
    /// How many tiles stand in a row; the page says it.
    @ObservationIgnored var columns = 4
    /// Grows with each step of the arrows, for a page that scrolls after them.
    var walked = 0
    private(set) var chosen: String?
    /// The controls of the chosen effect with what holds for every clip, and for the streamer in front.
    private(set) var defaults: ClipsLoad<ClipsEffectDefaults> = .idle
    /// Whose choices the panel shows; nil is everybody.
    var streamer: String? { didSet { if streamer != oldValue, let chosen { Task { await readDefaults(chosen) } } } }
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in } { didSet { start.tell = tell } }
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var came: Set<String> = []
    /// The effects that this clip can show at all; empty when the service did not say it.
    @ObservationIgnored private var canStand: Set<String> = []
    /// What the page chose by itself since a person last chose.
    @ObservationIgnored private var byItself: [String] = []

    init(backend: ClipsBackend, effects: EffectsModel) {
        self.backend = backend
        self.effects = effects
        start = StartModel(backend: backend)
        learned = LearnedModel(backend: backend)
        seen = EffectSeen(backend: backend)
        bare = BareStills(backend: backend)
        seen.refused = { [weak self] in self?.chooseAnother() ?? false }
    }

    var rows: [ClipsEffect] { effects.rows.value ?? [] }
    /// The sounds have a page of their own, and what only warns is shown when a person asks for it.
    var shown: [ClipsEffect] { rows.filter { tab == .sounds ? $0.group == "sound" : group == nil ? $0.group != "guards" && $0.group != "sound" : $0.group == group } }
    /// Two seconds of the clip on the stage with the captions under the pointer, else with the chosen ones.
    var previewMovie: URL? {
        guard tab == .captions else { return nil }
        return (start.styles.pointed ?? start.style?.id).flatMap { start.styles.movies[$0] }
    }

    var effect: ClipsEffect? { rows.first { $0.id == chosen } }

    /// The page shows its looks on this clip. What came into it by itself is shown best, then what can stand in it.
    func explain(_ clip: String?) async {
        let span = HubPerf.begin("clips.looks.explain", clip ?? "", awaits: true)
        defer { span.end() }
        guard let clip, backend.methods.contains(ClipsAPI.ExplainClip.name), let read = try? await backend.call(ClipsAPI.ExplainClip.self, .init(clipId: clip)) else { return }
        came = Set(read.effects.filter(\.came).map(\.effect))
        canStand = Set(read.effects.filter { $0.notByHand == nil }.map(\.effect))
        // What a person chose stays, also when this clip cannot show it.
        if !byItself.isEmpty { chosen = nil }
        chooseFirst()
    }

    func read() async {
        let span = HubPerf.begin("clips.looks.read", awaits: true)
        defer { span.end() }
        await effects.reload()
        chooseFirst()
    }

    /// The panel always belongs to a tile that is on the page.
    func chooseFirst() {
        guard !shown.contains(where: { $0.id == chosen }),
              let first = shown.first(where: { came.contains($0.id) && EffectSeen.isSeen($0) }) ?? shown.first(where: { $0.on && canStand.contains($0.id) }) ?? shown.first(where: \.on) ?? shown.first else { return }
        choose(first.id, byHand: false)
        byItself = [first.id]
        walked += 1
    }

    /// The page began with an effect that this clip cannot show. Nobody asked for just that one, so it goes on to the next.
    private func chooseAnother() -> Bool {
        guard let last = byItself.last, last == chosen, byItself.count < 12, let next = shown.first(where: { $0.on && !byItself.contains($0.id) && (canStand.isEmpty || canStand.contains($0.id)) }) else { return false }
        let tried = byItself + [next.id]
        choose(next.id, byHand: false)
        byItself = tried
        walked += 1
        return true
    }

    func choose(_ id: String, byHand: Bool = true) {
        byItself = []
        guard chosen != id else { return }
        if byHand { HubMainBusy.measure("clips.looks.choose") }
        chosen = id
        defaults = .loading
        Task { await readDefaults(id) }
    }

    func readDefaults(_ id: String) async {
        let span = HubPerf.begin("clips.looks.defaults", id, awaits: true)
        defer { span.end() }
        do {
            let read = try await backend.call(ClipsAPI.EffectStart.self, .init(effect: id, scope: streamer == nil ? "all" : "streamer", streamer: streamer))
            if chosen == id { defaults = .loaded(read) }
        } catch {
            if chosen == id { defaults = .failed(ClipsService.failure(error, of: ClipsAPI.EffectStart.name)) }
        }
    }

    func value(_ param: ClipsParam) -> ClipsValue? {
        guard let read = defaults.value else { return param.default }
        return (streamer == nil ? nil : read.streamer[param.id] ?? nil) ?? read.all[param.id] ?? nil ?? param.default
    }

    /// The window shows it at once, and the service hears the last one when the hand rests.
    func set(_ param: ClipsParam, to value: ClipsValue) {
        guard var read = defaults.value, let id = chosen else { return }
        if streamer == nil { read.all[param.id] = value } else { read.streamer[param.id] = value }
        defaults = .loaded(read)
        saving?.cancel()
        let values = streamer == nil ? read.all : read.streamer, own = streamer
        saving = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            do {
                let span = HubPerf.begin("clips.looks.save", id, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.EffectStart.self, .init(effect: id, scope: own == nil ? "all" : "streamer", streamer: own, values: values))
                if chosen == id { seen.again() }
            } catch {
                tell(ClipsService.failure(error, of: ClipsAPI.EffectStart.name))
                await readDefaults(id)
            }
        }
    }
}

extension ClipsAPI {
    /// For each effect: did it come into this clip, and could a person put it there?
    enum ExplainClip: ClipsMethod {
        static let name = "clip.explain"
        typealias Params = ClipRef
        struct Row: Decodable { let effect: String; let came: Bool; let notByHand: String? }
        struct Result: Decodable { let effects: [Row] }
    }
}

struct ClipsEffectDefaults: Decodable, Equatable {
    let effect: String
    let params: [ClipsParam]
    var all: [String: ClipsValue?]
    var streamer: [String: ClipsValue?]
}

extension ClipsAPI {
    /// The same method as EffectDefaults, with its answer: what an effect starts with. Without values it only reads.
    enum EffectStart: ClipsMethod {
        static let name = "effect.defaults"
        struct Params: Encodable { let effect: String; let scope: String; var streamer: String?; var values: [String: ClipsValue?]? }
        typealias Result = ClipsEffectDefaults
    }
}

extension ShellModel {
    /// The clip that the page Looks is about: the one on the stage, whose name stands over it. Only the small tiles borrow
    /// the head of another clip.
    var looked: ClipCard? { onStage ?? sample }
}
