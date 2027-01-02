import SwiftUI
import Observation

/// What the Look page reads and writes for the captions: the look of all lines goes through the captions of the service, which
/// writes every line again, and the look of one line is a value of that line.
@MainActor
@Observable
final class CaptionsShelf: StyleShelf {
    static let all = "all", line = "line"
    let use = LookUse.caption
    let library: LookLibrary
    /// Which lines a value is for.
    private var asked = CaptionsShelf.all
    private var held: LookValue?
    private var heldValues: [String: ClipsJSON] = [:]
    private(set) var line: ClipsAPI.GetItem.Result?

    @ObservationIgnored private unowned let model: ClipsWindowModel
    @ObservationIgnored private var reading: Task<Void, Never>?

    init(model: ClipsWindowModel) { (self.model, library) = (model, model.library(.caption)) }

    var styles: [LookStyle]? { library.styles }
    var fontDoor: LookFontDoor? { LookFontDoor(library) { ($0 as? ClipsFailure)?.sentence ?? $0.localizedDescription } }
    func picture(of style: LookStyle) -> CGImage? { library.picture(of: style) }
    func seen(_ styles: [LookStyle]) { library.seen(styles, word: model.strongWord) }

    func save(as title: String, over: LookStyle?) {
        guard let look else { return }
        let asked = (model.clipID, scope, model.chosenLine?.id)
        Task {
            // Another clip or line that was opened in the meantime keeps its captions.
            if let style = await library.save(look, as: title, over: over), asked == (model.clipID, scope, model.chosenLine?.id) { choose(style) }
            model.told(library)
        }
    }

    func copy(_ style: LookStyle, as title: String) {
        let asked = (model.clipID, scope, model.chosenLine?.id)
        Task {
            if let copy = await library.copy(style, as: title), asked == (model.clipID, scope, model.chosenLine?.id) { choose(copy) }
            model.told(library)
        }
    }

    func rename(_ style: LookStyle, as title: String) {
        Task {
            _ = await library.rename(style, as: title)
            model.told(library)
        }
    }

    func restore(_ style: LookStyle, revision: Int) {
        Task {
            _ = await library.restore(style, revision: revision)
            model.told(library, "“\(style.title)” is as it was before.")
        }
    }

    func forget(_ style: LookStyle) {
        Task {
            await library.forget(style)
            model.told(library, "“\(style.title)” is out of your styles. A clip that has it keeps it.")
        }
    }

    // MARK: One line or all

    var scopes: [LookScope] {
        let count = model.captionItems.count
        return count == 0 ? [] : [LookScope(Self.all, "All \(count) lines"), LookScope(Self.line, "This line", why: model.chosenLine == nil ? "Choose a line beside the clip first" : nil)]
    }

    var scope: String? {
        get { isLine ? Self.line : Self.all }
        set {
            asked = newValue ?? Self.all
            (held, heldValues) = (nil, [:])
        }
    }

    private var isLine: Bool { asked == Self.line && model.chosenLine != nil }

    func read(_ item: ClipsItem?) {
        reading?.cancel()
        guard let item, let clip = model.clipID else { return line = nil }
        if line?.item.id != item.id { (line, held, heldValues) = (nil, nil, [:]) }
        reading = Task {
            guard let read = try? await model.backend.call(ClipsAPI.GetItem.self, .init(clipId: clip, id: item.id)), !Task.isCancelled else { return }
            line = read
            if !model.edit.isBusy { (held, heldValues) = (nil, [:]) }
        }
    }

    /// The service has written the captions, so nothing is in the hand any more.
    func release() { if !model.edit.isBusy { (held, heldValues) = (nil, [:]) } }

    // MARK: The look

    var look: LookValue? { held ?? (isLine ? line?.look : model.gallery.answer?.chosen?.look) }

    func change(_ change: LookChange) {
        // The controls of one line stand on what was read of it, so nothing moves before that is here. And it never goes to all lines.
        if isLine, line?.item.id != model.chosenLine?.id { return }
        held = change.look
        if isLine, let item = model.chosenLine {
            if change.isHeld { still(of: item) } else { set(item, ["look": change.look.json], named: "\(change.name) of one line") }
        } else if change.isHeld {
            model.player.pause()
            model.edit.hold(captions: change.look, at: model.player.second)
        } else {
            model.edit.hold(captions: change.look, at: model.player.second)
            model.setCaptions("Captions: \(change.name)") { .init(clipId: $0, look: change.look, replace: $1) }
        }
    }

    func choose(_ style: LookStyle) {
        // The style is whole without the line, so it goes to the chosen line also while that line is still read.
        if isLine, let item = model.chosenLine {
            held = style.copyForAnEdit
            return set(item, ["look": style.copyForAnEdit.json], named: "Style of one line")
        }
        held = nil
        model.setCaptions("Captions: \(style.title)") { .init(clipId: $0, styleId: style.id, replace: $1) }
    }

    func why(_ path: String) -> String? {
        // Many lines take their time from what he says.
        path == "card" && isLine ? "How many words stand together is the same for all lines" : nil
    }

    var colors: [String] { [look?["fill.color"]?.text, look?["said.fill.color"]?.text, look?["accent.fill.color"]?.text].compactMap { $0 }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } } }

    private func still(of item: ClipsItem) {
        model.player.pause()
        var values = heldValues
        if let held { values["look"] = held.json }
        let second = model.player.second
        model.edit.hold(item.id, values, at: item.holds(second) ? second : (item.fromSec + item.toSec) / 2)
    }

    private func set(_ item: ClipsItem, _ values: [String: ClipsJSON], named name: String) {
        still(of: item)
        model.set(item, values, named: name)
    }

    // MARK: Rows of the captions

    func rows(_ place: LookPlace) -> [InspectorRow] { isLine ? line.map { rows(place, of: $0) } ?? [] : rowsOfAll(place) }

    private func rowsOfAll(_ place: LookPlace) -> [InspectorRow] {
        guard let captions = model.clip.value?.captions else { return [] }
        func param(_ id: String) -> [InspectorRow] { (captions.params ?? []).filter { $0.id == id }.map { model.row($0, of: captions) } }
        switch place {
        case .size: return param("size")
        case .letters: return param("words")
        case .word: return param("mark")
        case .place:
            guard let answer = model.gallery.answer else { return [] }
            let now = answer.chosen?.follow
            return [InspectorRow("clips.captions.follow", "They stand", .own(AnyView(FollowMenu(model: model, now: now, all: answer.follows))))] + param("place") + param("loud-larger") + param("speakers")
        case .end:
            // Without captions in the clip there is no "like this".
            guard model.look?.captions.value != "off" else { return [] }
            let streamer = model.clip.value?.clip.streamer
            return (streamer.map { slug in [InspectorRow("clips.captions.his", "Like this in his next clips", .button(symbol: nil, role: nil) { [weak self] in self?.model.keepCaptions(for: .creator) }, help: "Every new clip of \(model.streamerName(slug)) starts with these captions")] } ?? [])
                + [InspectorRow("clips.captions.always", "Like this in every next clip", .button(symbol: nil, role: nil) { [weak self] in self?.model.keepCaptions(for: .all) })]
        default: return []
        }
    }

    private func rows(_ place: LookPlace, of line: ClipsAPI.GetItem.Result) -> [InspectorRow] {
        let item = line.item
        func value(_ key: String) -> ClipsJSON? { heldValues[key] ?? line.values[key] }
        func number(_ key: String, _ title: String, _ range: ClosedRange<Double>, _ step: Double, unit: String) -> InspectorRow {
            var number = InspectorRow.Number(value(key)?.amount ?? range.lowerBound, in: range, step: step, words: { "\(($0 * 100).formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US"))))\(unit)" }, move: { [weak self] in
                self?.heldValues[key] = .number($0)
                self?.still(of: item)
            }, settle: { [weak self] in
                self?.heldValues[key] = .number($0)
                self?.set(item, [key: .number($0)], named: "\(title) of one line")
            })
            (number.shownTimes, number.isTyped) = (100, true)
            return InspectorRow("clips.line.\(key)", title, .number(number))
        }
        switch place {
        case .words: return [InspectorRow("clips.line.words", "The words", .text(value("text")?.string ?? item.title, move: { [weak self] in
                self?.heldValues["text"] = .text($0)
                self?.still(of: item)
            }, settle: { [weak self] in
                let words = $0.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !words.isEmpty, words != line.values["text"]?.string else { return }
                self?.set(item, ["text": .text(words)], named: "Words of one line")
            }))]
        case .size: return [number("size", "Size", 0.02...0.15, 0.001, unit: "")]
        case .word:
            let words = (value("text")?.string ?? "").split(separator: " ").map(String.init)
            guard words.count > 1 else { return [] }
            let marked = value("accent")?["word"]?.amount.map { String(Int($0)) } ?? "none"
            return [InspectorRow("clips.line.accent", "The marked word", .choice(.init(marked, [.init("none", "None")] + words.enumerated().map { .init(String($0.offset), $0.element) }) { [weak self] picked in
                self?.set(item, ["accent": Double(picked).map { .fields(["word": .number($0)]) } ?? .text("none")], named: "Marked word")
            }))]
        case .place: return [number("x", "X", 0...1, 0.005, unit: " %"), number("y", "Y", 0...1, 0.005, unit: " %")]
        case .end: return [InspectorRow("clips.line.away", "Take this line out", .button(symbol: "trash.fill", role: .destructive) { [weak self] in self?.model.remove(item) })]
        default: return []
        }
    }
}

/// Where all of the captions stand, with the reason of the places that this clip cannot have.
private struct FollowMenu: View {
    let model: ClipsWindowModel
    let now: String?
    let all: [ClipsCaptions.Follow]

    var body: some View {
        MenuButton(style: .clipsKey(.quiet), items: {
            all.map { follow in .action(follow.blocked.map { "\(follow.title): \($0)" } ?? follow.title, checked: follow.id == now, enabled: follow.blocked == nil) { model.choose(follow: follow) } }
        }) { KeyLabel(title: all.first { $0.id == now }?.title ?? "Choose", symbol: "chevron.down") }
    }
}

extension ClipsWindowModel {
    /// One word of this clip that stands on the small pictures of the styles.
    var strongWord: String? {
        let words = (clip.value?.words ?? []).filter { plays(($0.fromSec + $0.toSec) / 2) }
        return StrongWord.of(TimelineWords.phrases(words).map { words[$0.words].map(\.text).joined(separator: " ") })
    }

    /// The caption line that is chosen beside the clip or on it.
    var chosenLine: ClipsItem? { element.flatMap { $0.kind == "caption" ? item($0.id) : nil } }

    /// A control of an effect as a row of a page.
    func row(_ param: ClipsParam, of proposal: ClipsProposal) -> InspectorRow { ParamControl(handle: handle(param, of: proposal)).row }
}
