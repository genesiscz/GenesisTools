import Observation
import SwiftUI

/// What the Look page reads and writes for a text or a note of the open clip: the library of the service, the look of the chosen
/// element, and its words, its size, its time and its place. A moving hand asks only for a still; the value where it rests is
/// one step of Undo.
@MainActor
@Observable
final class ClipsShelf: StyleShelf {
    let use: LookUse
    let library: LookLibrary
    /// The chosen element with its values, as the service has them.
    private(set) var element: ClipsAPI.GetItem.Result?
    /// What a hand moves now, until the service has it.
    private var held: LookValue?
    private var heldValues: [String: ClipsJSON] = [:]

    @ObservationIgnored private unowned let model: ClipsWindowModel
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var lastRest = 0.0

    init(model: ClipsWindowModel, library: LookLibrary) { (self.model, self.library, use) = (model, library, library.use) }

    var fontDoor: LookFontDoor? { LookFontDoor(library) { ($0 as? ClipsFailure)?.sentence ?? $0.localizedDescription } }

    // MARK: Reading

    /// The chosen element has other values: another one was chosen, or something changed it.
    func read(_ item: ClipsItem?) {
        reading?.cancel()
        guard let item, let clip = model.clipID else { return (element, held, heldValues) = (nil, nil, [:]) }
        if element?.item.id != item.id { (element, held, heldValues) = (nil, nil, [:]) }
        reading = Task {
            guard let read = try? await model.backend.call(ClipsAPI.GetItem.self, .init(clipId: clip, id: item.id)), !Task.isCancelled else { return }
            element = read
            if !model.edit.isBusy { (held, heldValues) = (nil, [:]) }
        }
    }

    var styles: [LookStyle]? { library.styles }
    func picture(of style: LookStyle) -> CGImage? { library.picture(of: style) }
    func seen(_ styles: [LookStyle]) { library.seen(styles, word: model.strongWord) }

    // MARK: The look

    var look: LookValue? { held ?? element?.look ?? (element == nil ? nil : styles?.first?.look) }

    func change(_ change: LookChange) {
        guard let element else { return }
        held = change.look
        if change.isHeld { still() } else { save(["look": change.look.json], named: change.name, of: element.item) }
    }

    func choose(_ style: LookStyle) {
        let look = style.copyForAnEdit
        guard let element else {
            let words: ClipsJSON = .text(use == .note ? model.noteStart : model.textStart)
            return model.add(.text, ["text": words, "look": look.json, "x": .number(use == .note ? 0.42 : 0.5), "size": .number(use == .note ? 0.05 : 0.06)], for: use == .note ? 4 : 3,
                             named: use == .note ? "Note" : "Text")
        }
        held = look
        save(["look": look.json], named: "Style: \(style.title)", of: element.item)
    }

    /// The still with everything that the hand holds.
    private func still() {
        guard let element else { return }
        model.player.pause()
        var values = heldValues
        if let held { values["look"] = held.json }
        let item = element.item
        model.edit.hold(item.id, item.placed(values, at: restSecond), at: item.motion == nil ? seen(item) : item.keySecond(restSecond))
    }

    /// The second that the values on the page are of. While the clip plays it is the one where it started, so that the page is
    /// not drawn with every picture.
    private var restSecond: Double {
        if !model.player.isPlaying { lastRest = model.player.second }
        return lastRest
    }

    /// A second at which the element stands whole: it is still coming in at its start.
    private func seen(_ item: ClipsItem) -> Double {
        let second = model.player.second
        return item.holds(second) && second > item.fromSec + 0.5 ? second : min(item.fromSec + 1, (item.fromSec + item.toSec) / 2)
    }

    private func save(_ values: [String: ClipsJSON], named name: String, of item: ClipsItem) {
        still()
        model.set(item, item.placed(values, at: restSecond), named: name)
    }

    // MARK: The library

    func save(as title: String, over: LookStyle?) {
        guard let look else { return }
        let asked = (model.clipID, model.element)
        Task {
            // Another clip or element that was opened in the meantime keeps its look.
            if let style = await library.save(look, as: title, over: over), asked == (model.clipID, model.element) { choose(style) }
            model.told(library)
        }
    }

    func copy(_ style: LookStyle, as title: String) {
        let asked = (model.clipID, model.element)
        Task {
            if let copy = await library.copy(style, as: title), asked == (model.clipID, model.element) { choose(copy) }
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
            model.told(library, "“\(style.title)” is out of your styles. What has it keeps it.")
        }
    }

    // MARK: Rows of the element

    var colors: [String] {
        let looks = [look] + (styles ?? []).filter { style in model.items.contains { $0.look == style.id } }.map { Optional($0.look) }
        return looks.compactMap { $0?["fill.color"]?.text }.reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }

    /// Of an element with keys the place, the size and how it is seen are the ones at the playhead.
    private func value(_ key: String) -> ClipsJSON? {
        if let held = heldValues[key] { return held }
        if let item = element?.item, let place = item.motion?.place(at: Int64(sec: item.keySecond(restSecond))), let word = Self.placeWords[key] { return .number(place[keyPath: word]) }
        return element?.values[key]
    }

    private static let placeWords: [String: KeyPath<MotionPlace, Double>] = ["x": \.x, "y": \.y, "size": \.size, "opacity": \.opacity, "turn": \.turn]

    var keys: KeyHand? {
        guard let item = element?.item else { return nil }
        let motion = item.motion, now = { [self] in item.keySecond(restSecond) }
        let set = { [model] (values: [String: ClipsJSON], name: String) in
            model.player.pause()
            model.set(item, values, named: name)
        }
        return KeyHand(track: motion, now: { Int64(sec: now()) }, clock: { ClipsTime.fine($0.sec) }, toggle: {
            let at: ClipsJSON = .fields(["at": .number(now())]), isThere = motion?.index(at: Int64(sec: now())) != nil
            set([isThere ? "unkey" : "key": at], isThere ? "Remove Key" : "Add Key")
        }, go: { [model] in model.show($0.sec) }, ease: { index, ease in
            guard let key = motion?.keys[index] else { return }
            set(["key": .fields(["at": .number(key.atUs.sec), "ease": .text(ease.rawValue)])], "Key Change")
        }, clear: {
            // Plain values end the movement, and it stays as it is at this second.
            guard let place = motion?.place(at: Int64(sec: now())) else { return }
            set(Self.placeWords.mapValues { .number(place[keyPath: $0]) }, "Remove Keys")
        })
    }

    func rows(_ place: LookPlace) -> [InspectorRow] {
        guard let element else { return [] }
        let item = element.item
        return switch place {
        case .words: words(item)
        case .size: [number("size", "Size", value("size")?.amount ?? 0.055, TextSize.least...TextSize.most(value("text")?.string ?? item.title, behindPerson: value("behind")?.string == "person"), 0.001, times: 100, item) { ["size": .number($0)] }]
        case .letters: [number("wide", "Wide", block("width")?.amount ?? 0.8, 0.15...0.95, 0.01, times: 100, unit: " %", item) { [weak self] in ["block": self?.block(with: "width", .number($0)) ?? .null] },
                        // The dot on the picture turns it, so its number stands beside the size, which a corner changes.
                        number("turn", "Turn", value("turn")?.amount ?? 0, -360...360, 1, times: 1, unit: "°", item) { ["turn": .number($0)] },
                        InspectorRow("clips.look.align", "Lines", .choice(.init(block("align")?.string ?? "center", [.init("left", "Left"), .init("center", "Middle"), .init("right", "Right")]) { [weak self] in
                            guard let self else { return }
                            self.save(["block": self.block(with: "align", .text($0))], named: "Lines \($0)", of: item)
                        }))]
        case .word: []
        case .time: [time("from", "From", item.fromSec, item) { ["from": .number($0)] }, length(item)]
        case .place: [number("x", "X", value("x")?.amount ?? 0.5, 0...1, 0.005, times: 100, unit: " %", item) { ["x": .number($0)] }, number("y", "Y", value("y")?.amount ?? 0.12, 0...1, 0.005, times: 100, unit: " %", item) { ["y": .number($0)] },
                      number("opacity", "Seen", value("opacity")?.amount ?? 1, 0...1, 0.01, times: 100, unit: " %", item) { ["opacity": .number($0)] },
                      InspectorRow("clips.look.depth", "Depth", .choice(.init(value("behind")?.string == "person" ? "person" : "none", [.init("none", "In front"), .init("person", "Behind him")]) { [weak self] in
                          self?.save(["behind": .text($0)], named: $0 == "person" ? "Behind Him" : "In Front", of: item)
                      }))]
        case .end: [InspectorRow("clips.look.copy", "", .own(AnyView(ElementCopy(model: model, item: item)))),
                    InspectorRow("clips.look.twice", "One more like it", .button(symbol: "doc.on.doc.fill", role: nil) { [weak self] in self?.model.duplicate(item) }),
                    InspectorRow("clips.look.away", "Take it out", .button(symbol: "trash.fill", role: .destructive) { [weak self] in self?.model.remove(item) })]
        }
    }

    /// A note has its lines as fields of their own; the words of a text stand in one field.
    private func words(_ item: ClipsItem) -> [InspectorRow] {
        let text = value("text")?.string ?? item.title
        guard use == .note else { return [field("words", "The words", text, item) { $0 }] }
        var lines = text.components(separatedBy: "\n")
        while lines.count < 2 { lines.append("") }
        return lines.enumerated().map { index, line in
            field("line\(index)", index == 0 ? "Name" : index == 1 ? "Second line" : "Line \(index + 1)", line, item) { typed in
                var next = lines
                next[index] = typed
                while next.count > 1, next.last?.isEmpty == true { next.removeLast() }
                return next.joined(separator: "\n")
            }
        }
    }

    private func field(_ id: String, _ title: String, _ text: String, _ item: ClipsItem, _ whole: @escaping (String) -> String) -> InspectorRow {
        InspectorRow("clips.look.\(id)", title, .text(text, move: { [weak self] in
            self?.heldValues["text"] = .text(whole($0))
            self?.still()
        }, settle: { [weak self] typed in
            let next = whole(typed).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let self, !next.isEmpty, next != self.element?.values["text"]?.string else { return }
            self.heldValues["text"] = .text(next)
            self.save(["text": .text(next)], named: "Words of \(item.title)", of: item)
        }))
    }

    private func block(_ key: String) -> ClipsJSON? { value("block")?[key] }
    private func block(with key: String, _ next: ClipsJSON) -> ClipsJSON {
        var fields: [String: ClipsJSON] = if case .fields(let now)? = value("block") { now } else { [:] }
        fields[key] = next
        return .fields(fields)
    }

    private func number(_ id: String, _ title: String, _ now: Double, _ range: ClosedRange<Double>, _ step: Double, times: Double, unit: String = "", _ item: ClipsItem, _ values: @escaping (Double) -> [String: ClipsJSON]) -> InspectorRow {
        var number = InspectorRow.Number(now, in: range, step: step, words: { "\(($0 * times).formatted(.number.precision(.fractionLength(0...1)).locale(Locale(identifier: "en_US"))))\(unit)" }, move: { [weak self] in
            self?.heldValues.merge(values($0)) { $1 }
            self?.still()
        }, settle: { [weak self] in
            self?.heldValues.merge(values($0)) { $1 }
            self?.save(values($0), named: "\(title) of \(item.title)", of: item)
        })
        (number.shownTimes, number.isTyped) = (times, true)
        return InspectorRow("clips.look.\(id)", title, .number(number))
    }

    private func time(_ id: String, _ title: String, _ now: Double, _ item: ClipsItem, _ values: @escaping (Double) -> [String: ClipsJSON]) -> InspectorRow {
        var number = InspectorRow.Number(now, in: 0...max(1, model.timeline.scale.duration), step: 0.1, words: ClipsTime.fine, move: { _ in }, settle: { [weak self] in self?.model.set(item, values($0), named: "\(title) of \(item.title)") })
        number.isTyped = true
        return InspectorRow("clips.look.\(id)", title, .number(number))
    }

    private func length(_ item: ClipsItem) -> InspectorRow {
        var number = InspectorRow.Number(item.toSec - item.fromSec, in: 0.2...60, step: 0.1, words: ClipsWindowModel.seconds, move: { _ in },
                                         settle: { [weak self] in self?.model.set(item, ["to": .number(item.fromSec + $0)], named: "Time of \(item.title)") })
        number.isTyped = true
        return InspectorRow("clips.look.lasts", "Lasts", .number(number))
    }
}

