import AppKit
import Foundation
import Observation

/// How every new clip starts: its layout, its captions on or off, and how much the director does.
struct ClipsStart: Decodable, Equatable {
    var layout: String
    var zooms: String
    var chat: String
    var captions: Bool
    var mode: String
}

extension ClipsAPI {
    /// The same method as LookDefaults, with its answer. Without `look` it only reads.
    enum LookStart: ClipsMethod {
        static let name = "look.defaults"
        struct Params: Encodable { let scope: String; var streamer: String?; var look: [String: ClipsValue]? }
        struct Result: Decodable { let look: ClipsStart }
    }
}

/// The captions and the layout that new clips get. Both can hold for everybody or for one streamer.
@MainActor
@Observable
final class StartModel {
    private let backend: ClipsBackend
    /// Every style in its own letters, and two seconds of the clip on the stage in the one under the pointer.
    let styles: StyleGallery
    private(set) var look: ClipsLoad<ClipsStart> = .idle
    private(set) var captions: ClipsEffectDefaults?
    private(set) var stills: [String: String] = [:]
    /// Why the clip of the stage cannot stand in a layout.
    private(set) var refused: [String: String] = [:]
    /// The layout that the arrows stand on.
    var pointedLayout: String?
    var streamer: String? { didSet { if streamer != oldValue { Task { await read(clip) } } } }
    @ObservationIgnored private var clip: String?
    @ObservationIgnored private var stillsOf: String?
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in }

    static let layouts: [(id: String, title: String, about: String)] = [
        ("steady", "Face on top", "His face above, the game below, and nothing moves."),
        ("moving", "Moving", "The larger one of the two changes with what happens."),
        ("face", "Only the face", "He fills the picture. Good for a talk without a game."),
        ("whole", "Whole picture", "The stream as it was, with black above and below."),
    ]

    init(backend: ClipsBackend) {
        self.backend = backend
        styles = StyleGallery(backend: backend)
    }

    private var scope: String { streamer == nil ? "all" : "streamer" }

    func read(_ clip: String?) async {
        let span = HubPerf.begin("clips.looks.start", clip ?? "", awaits: true)
        defer { span.end() }
        self.clip = clip
        if backend.methods.contains(ClipsAPI.CaptionStyles.name) { styles.read(clip) }
        do {
            look = .loaded(try await backend.call(ClipsAPI.LookStart.self, .init(scope: scope, streamer: streamer)).look)
        } catch {
            if look.value == nil { look = .failed(ClipsService.failure(error, of: ClipsAPI.LookStart.name)) }
        }
        captions = try? await backend.call(ClipsAPI.EffectStart.self, .init(effect: CaptionStyle.effect, scope: scope, streamer: streamer))
        await styles.reading?.value
        if self.clip == clip { restOnChosen() }
    }

    /// The movie of a clip without words shows no captions, so the example speaks in the chosen style.
    private func restOnChosen() { styles.rest(on: styles.answer?.example == nil ? nil : style?.id) }

    /// The finished clip in each layout, small, drawn by the same code that exports it.
    func readStills(_ clip: String, at second: Double) async {
        guard stillsOf != clip else { return }
        stillsOf = clip
        (stills, refused) = ([:], [:])
        let span = HubPerf.begin("clips.looks.stills", clip, awaits: true)
        defer { span.end() }
        for layout in Self.layouts {
            do {
                let answer = try await backend.call(ClipsAPI.Still.self, .init(clipId: clip, look: ["layout": .text(layout.id)], atSec: second, width: 360))
                guard stillsOf == clip else { return }
                stills[layout.id] = answer.path
            } catch {
                guard stillsOf == clip else { return }
                refused[layout.id] = ClipsService.failure(error, of: ClipsAPI.Still.name).sentence
            }
        }
    }

    // MARK: Captions

    /// The style that a new clip gets: chosen for this streamer, for everybody, or the first one.
    var style: ClipsCaptions.Style? {
        guard look.value?.captions != false else { return nil }
        return text("style").flatMap(styles.style) ?? styles.answer?.styles.first
    }

    private func text(_ id: String) -> String? { own(id)?.text ?? captions?.params.first { $0.id == id }?.default?.text }
    private func own(_ id: String) -> ClipsValue? { (streamer == nil ? nil : captions?.streamer[id] ?? nil) ?? captions?.all[id] ?? nil }

    func choose(_ next: ClipsCaptions.Style) {
        HubMainBusy.measure("clips.looks.style")
        // Another style begins as it is, without the changes that were made to the one before.
        var values: [String: ClipsValue?] = [:]
        for id in (streamer == nil ? captions?.all : captions?.streamer)?.keys.map({ $0 }) ?? [] where id != "follow" { values.updateValue(nil, forKey: id) }
        values.updateValue(.text(next.id), forKey: "style")
        save(values, waits: false)
        if look.value?.captions == false { set("captions", .flag(true)) }
    }

    func turnCaptionsOff() { set("captions", .flag(false)) }

    /// The controls of the panel: what a person changes first.
    var controls: [ClipsParam] {
        let letters = (captions?.params ?? []).filter { ["size", "words"].contains($0.id) }
        let looks = (styles.answer?.params ?? []).filter { ["said-color", "come"].contains($0.id) }
        return letters + looks
    }

    func value(_ param: ClipsParam) -> ClipsValue? { own(param.id) ?? (style?.values[param.id] ?? nil) ?? param.default }

    func set(_ param: ClipsParam, to value: ClipsValue) { save([param.id: value], waits: true) }

    private func save(_ values: [String: ClipsValue?], waits: Bool) {
        guard var now = captions else { return }
        for (id, value) in values {
            if streamer == nil { now.all.updateValue(value, forKey: id) } else { now.streamer.updateValue(value, forKey: id) }
        }
        captions = now
        restOnChosen()
        saving?.cancel()
        let whole = streamer == nil ? now.all : now.streamer, scope = scope, streamer = streamer
        saving = Task {
            if waits { try? await Task.sleep(for: .milliseconds(400)) }
            guard !Task.isCancelled else { return }
            do {
                let span = HubPerf.begin("clips.looks.saveStyle", awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.EffectStart.self, .init(effect: CaptionStyle.effect, scope: scope, streamer: streamer, values: whole))
                styles.forgetMovies()
            } catch {
                tell(ClipsService.failure(error, of: ClipsAPI.EffectStart.name))
                captions = try? await backend.call(ClipsAPI.EffectStart.self, .init(effect: CaptionStyle.effect, scope: scope, streamer: streamer))
            }
        }
    }

    // MARK: Layout and the amounts

    func set(_ part: String, _ value: ClipsValue) {
        guard let before = look.value else { return }
        var next = before
        switch part {
        case "layout": next.layout = value.text ?? next.layout
        case "zooms": next.zooms = value.text ?? next.zooms
        case "chat": next.chat = value.text ?? next.chat
        case "mode": next.mode = value.text ?? next.mode
        default: next.captions = value.flag ?? next.captions
        }
        guard next != before else { return }
        HubMainBusy.measure("clips.looks.start")
        look = .loaded(next)
        Task {
            do {
                let span = HubPerf.begin("clips.looks.saveStart", part, awaits: true)
                defer { span.end() }
                look = .loaded(try await backend.call(ClipsAPI.LookStart.self, .init(scope: scope, streamer: streamer, look: [part: value])).look)
            } catch {
                look = .loaded(before)
                tell(ClipsService.failure(error, of: ClipsAPI.LookStart.name))
            }
        }
    }
}
