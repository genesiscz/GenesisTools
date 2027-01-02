import Foundation
import GenesisKitEditing
import SwiftUI

/// The style library of the recorder service, one for each use, for all windows of the editor.
@MainActor
enum RecorderStyleLibrary {
    private static var known: [LookUse: LookLibrary] = [:]

    static func of(_ use: LookUse) -> LookLibrary {
        if let library = known[use] { return library }
        let commands = RecorderCommands(), library = LookLibrary(use) { method, params in try await commands.ask(method, params) }
        known[use] = library
        return library
    }
}

extension RecorderCommands {
    /// One call of the library. Without a service the same answer comes from the command line.
    func ask(_ method: String, _ params: LookValue) async throws -> LookValue {
        // A look goes to the command line only as a file, and the service comes back in seconds.
        if method == "styles.save", link()?.isConnected != true { throw EditorModel.ApplyFailure(reason: "The recorder service does not answer. Try again in a moment.") }
        let sent = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        let answer: Any? = try await withCheckedThrowingContinuation { done in
            run(method, params: sent, argv: Self.argv(method, params), json: true) { done.resume(with: $0.map { $0 }.mapError { $0 as Error }) }
        }
        return try JSONDecoder().decode(LookValue.self, from: JSONSerialization.data(withJSONObject: answer ?? [String: Any](), options: .fragmentsAllowed))
    }

    private static func argv(_ method: String, _ params: LookValue) -> [String] {
        // The two doors of a font are a level deeper than the others.
        if method == "styles.font.add" {
            let title = params["title"]?.text.map { ["--title", $0] } ?? []
            return ["recorder", "styles", "font", "add", params["path"]?.text ?? "", "--licence", params["licence"]?.text ?? ""] + title + ["--json"]
        }
        if method == "styles.font.remove" { return ["recorder", "styles", "font", "remove", params["family"]?.text ?? "", "--json"] }
        let verb = method.split(separator: ".").last.map(String.init) ?? "", use = params["use"]?.text.map { ["--kind", "text", "--use", $0] } ?? []
        let word = params["word"]?.text.map { ["--word", $0] } ?? []
        let names = [params["id"]?.text, params["title"]?.text, params["revision"]?.number.map { String(Int($0)) }].compactMap { $0 }
        return ["recorder", "styles", verb] + names + (params["ids"]?.list?.compactMap(\.text) ?? []) + use + word + ["--json"]
    }
}

/// The Look page of the recording editor: its captions, or the text or the note that is chosen.
@MainActor
@Observable
final class RecorderStyleShelf: StyleShelf {
    let use: LookUse
    @ObservationIgnored private let model: EditorModel
    @ObservationIgnored private let library: LookLibrary
    /// The last tree of the look: the page reads it a few times for each picture, and a new tree goes through JSON.
    @ObservationIgnored private var last: (look: TextLook, tree: LookValue)?

    init(_ model: EditorModel, _ use: LookUse, library: LookLibrary? = nil) {
        (self.model, self.use) = (model, use)
        self.library = library ?? RecorderStyleLibrary.of(use)
    }

    /// nil: nothing is chosen, and a style makes a new text. Captions that are off have no values, and a style brings them back.
    var target: LookTarget? {
        if use == .caption { return model.project.captions?.show == true ? .captions : nil }
        guard case .text(let id) = model.selection, model.project.texts?.contains(where: { $0.id == id }) == true else { return nil }
        return .text(id)
    }

    /// Each time the page opens: an agent or another window may have saved a style since. The page keeps what it has meanwhile.
    func load() async {
        word = StrongWord.of(model.zoom.captionLines.map(\.text))
        await library.load()
    }

    /// A strong word of this recording's transcript; nil without one. The windows of this app share the library.
    private var word: String?

    var styles: [LookStyle]? { library.styles }
    var fontDoor: LookFontDoor? { LookFontDoor(library) { ($0 as? EditorModel.ApplyFailure)?.reason ?? EditorSession.reason($0) } }
    func picture(of style: LookStyle) -> CGImage? { library.picture(of: style, word: word ?? "") }
    func seen(_ styles: [LookStyle]) { library.seen(styles, word: word) }

    var look: LookValue? {
        guard let target else { return nil }
        // A text of before looks were data has the look of the library that is called like its style.
        guard let look = model.look(of: target) else { return model.note(target).flatMap { note in styles?.first { $0.id == note.style.rawValue }?.copyForAnEdit } }
        let tree: LookValue
        if let last, last.look == look { tree = last.tree } else {
            guard let read = try? LookValue(look) else { return nil }
            (tree, last) = (read, (look, read))
        }
        // A look that was asked for by the name of a style, as an op does it, is that style.
        guard look.from == nil, let id = model.lookName(of: target), let style = styles?.first(where: { $0.id == id }) else { return tree }
        return tree.setting("from", to: ["style": .text(id), "revision": .number(Double(style.revision))])
    }

    func change(_ change: LookChange) { write(change.look, for: target, isHeld: change.isHeld) }

    func choose(_ style: LookStyle) {
        if use != .caption, target == nil { return model.addText(in: style) }
        write(style.copyForAnEdit, for: target, isHeld: false)
    }

    private func write(_ tree: LookValue, for chosen: LookTarget?, isHeld: Bool) {
        guard let target = chosen ?? (use == .caption ? .captions : nil) else { return }
        do {
            let look: TextLook = try tree.decoded()
            model.setLook(look, for: target, isHeld: isHeld)
        } catch { model.show("This look cannot be read.", error: true) }
    }

    // MARK: The library

    /// What the library was asked for: the element and how it looked at that moment.
    private struct Asked: Equatable {
        let target: LookTarget?
        let look: TextLook?
        /// A text of before looks were data has no look. Its own fields say how it is drawn.
        let style: EditProject.TextStyle?
        let color: String?
        let accent: EditProject.TextAccent?
        let animate: EditProject.TextAnimate?
    }

    private func state(of target: LookTarget?) -> Asked {
        let note = model.note(target)
        return Asked(target: target, look: target.flatMap(model.look(of:)), style: note?.style, color: note?.color, accent: note?.accent, animate: note?.animate)
    }

    func save(as title: String, over: LookStyle?) {
        guard let look else { return }
        let asked = state(of: target)
        Task { take(await library.save(look, as: title, over: over), asked, "Saved \(title)") }
    }

    func copy(_ style: LookStyle, as title: String) {
        let asked = state(of: target)
        Task { take(await library.copy(style, as: title), asked, "Copied to \(title)") }
    }
    func rename(_ style: LookStyle, as title: String) { Task { _ = await library.rename(style, as: title); tell("Renamed to \(title)") } }
    func restore(_ style: LookStyle, revision: Int) {
        let asked = state(of: target)
        Task { take(await library.restore(style, revision: revision), asked, "\(style.title) is version \(revision) again") }
    }

    func forget(_ style: LookStyle) {
        Task {
            await library.forget(style)
            tell("Forgot \(style.title). This edit keeps its copy.")
        }
    }

    /// The element that was asked about is of the saved style from now on, also when another one is chosen by now. One
    /// that got another look meanwhile keeps it.
    private func take(_ style: LookStyle?, _ asked: Asked, _ words: String) {
        if let style {
            if let target = asked.target {
                if self.state(of: target) == asked { write(style.copyForAnEdit, for: target, isHeld: false) }
            } else if target == nil {
                choose(style)
            }
        }
        tell(words)
    }

    private func tell(_ words: String) {
        if let problem = library.problem { model.show("The style is unchanged: \((problem as? EditorModel.ApplyFailure)?.reason ?? EditorSession.reason(problem))", error: true) } else { model.show(words, error: false) }
    }

    // MARK: What only this edit knows

    func why(_ path: String) -> String? {
        switch path {
        case "accent": use == .caption ? "These captions mark no word" : model.note(target)?.accent == nil ? "Choose the marked word first" : nil
        case "shout": use == .caption ? "These captions do not know what is shouted" : nil
        case "speakers": use == .caption ? "These captions do not know who speaks" : nil
        default: nil
        }
    }

    /// The colours that the texts and the captions of this edit have.
    var colors: [String] {
        let looks = (model.project.looks ?? [:]).sorted { $0.key < $1.key }.map(\.value)
        let own = looks.flatMap { [$0.fill.color, $0.box?.color, $0.said?.fill?.color, $0.accent?.fill?.color].compactMap { $0 } }
        return own + (model.project.texts ?? []).compactMap(\.color) + (model.project.shapes ?? []).map(\.color)
    }

    func rows(_ place: LookPlace) -> [InspectorRow] {
        switch target {
        case .text(let id)?: model.note(target).map { TextRows(model: model, id: id, note: model.shown($0), isNote: use == .note).rows(place) } ?? []
        case .captions?: captionRows(place)
        case nil: place == .words && use != .caption ? [InspectorRow("recorder.text.none", Self.start(use), .note)] : []
        }
    }

    var keys: KeyHand? {
        guard case .text(let id)? = target, let note = model.note(target) else { return nil }
        return model.keyHand(note) { [model] change in model.updateText(id, change) }
    }

    private static func start(_ use: LookUse) -> String {
        use == .note ? "A click on a style writes a note at the playhead: a name, and a smaller line under it." : "A click on a style writes a text at the playhead. It stands still through a zoom."
    }

    private func captionRows(_ place: LookPlace) -> [InspectorRow] {
        guard let captions = model.project.captions else { return [] }
        switch place {
        case .size:
            var size = InspectorRow.Number(captions.size, in: EditLimits.captionsSize, step: 0.001, words: { String(format: "%.1f %%", $0 * 100) }, move: { value in
                self.model.setLooks { $0.captions?.size = value }
            })
            size.shownTimes = 100
            return [InspectorRow("recorder.style.captionsSize", "Size", .number(size), spoken: "Caption text size")]
        case .place:
            let options = EditProject.CaptionPosition.allCases.map { InspectorRow.Choice.Option($0.rawValue, $0.rawValue.capitalized) }
            return [InspectorRow("recorder.style.captionsPosition", "Stands", .choice(.init(captions.position.rawValue, options) { raw in
                guard let position = EditProject.CaptionPosition(rawValue: raw) else { return }
                self.model.setLooks { $0.captions?.position = position }
            }))]
        default: return []
        }
    }
}

/// The values of a text that are not its look: its words, its place, its time.
@MainActor
private struct TextRows {
    let model: EditorModel
    let id: String
    let note: EditProject.TextNote
    let isNote: Bool

    func rows(_ place: LookPlace) -> [InspectorRow] {
        switch place {
        case .words:
            isNote ? lines : [InspectorRow("recorder.text.words", "", .text(note.text, move: { _ in }, settle: keep), spoken: "Text", help: "Return ends the typing, ⌥Return starts a new line", wantsKeys: wantsKeys)]
        case .size: [InspectorRow("recorder.text.size", "Size", .number(size), spoken: "Text size")]
        case .letters:
            [InspectorRow("recorder.text.width", "Wide", .number(percent(note.block?.width ?? 0.8, 0.15...0.95) { value in set { $0.block = .init(width: value, align: $0.block?.align) } }), spoken: "Where the lines break"),
             InspectorRow("recorder.text.turn", "Turn", .number(degrees), spoken: "Turned by", help: "Degrees, to the right. The tilt of the style comes on top of that"),
             InspectorRow("recorder.text.align", "Lines", .choice(.init((note.block?.align ?? .center).rawValue, [.init("left", "Left"), .init("center", "Centre"), .init("right", "Right")]) { raw in
                 set { $0.block = .init(width: $0.block?.width, align: EditProject.TextAlign(rawValue: raw)) }
             }))]
        case .word: [InspectorRow("recorder.text.word", "Marked word", .choice(.init(note.accent.map { String($0.word) } ?? "", words) { mark(Int($0)) }))]
        case .time: [seconds("from", "From", times.fromUs, 0...max(0, PlayedTimes.us(times.whole) - 200_000)) { [times] start, note in (note.startUs, note.endUs) = times.moved(toUs: start) },
                     seconds("lasts", "Lasts", times.lastsUs, 200_000...max(300_000, PlayedTimes.us(times.whole) - times.fromUs)) { [times] long, note in note.endUs = times.end(afterUs: long) }]
        case .place: standing
        case .end: [InspectorRow("recorder.text.copyLook", "", .own(AnyView(ElementCopyLook(model: model, ref: ItemRef(kind: isNote ? "note" : "text", id: id), word: isNote ? "note" : "text")))),
                    InspectorRow("recorder.text.delete", "Delete", .button(symbol: "trash", role: .destructive) { model.deleteText(id) })]
        }
    }

    /// A note has a field for each line, and an empty second one can be filled.
    private var lines: [InspectorRow] {
        let lines = note.text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        return (0..<max(2, lines.count)).map { place in
            InspectorRow("recorder.note.line\(place + 1)", place == 0 ? "Name" : place == 1 ? "Second line" : "Line \(place + 1)", .text(place < lines.count ? lines[place] : "", move: { _ in }, settle: { words in
                var next = lines + Array(repeating: "", count: max(0, place + 1 - lines.count))
                next[place] = words.replacingOccurrences(of: "\n", with: " ")
                while next.count > 1, next.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { next.removeLast() }
                keep(next.joined(separator: "\n"))
            }), wantsKeys: place == 0 ? wantsKeys : nil)
        }
    }

    private var wantsKeys: (() -> Void)? { model.textToType == id ? { [model] in model.textToType = nil } : nil }

    private func keep(_ words: String) {
        if let refusal = EditLimits.text.refusal(words) { return model.show(refusal, error: true) }
        if !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { set { $0.say(words) } }
    }

    private var standing: [InspectorRow] {
        let numbers = [InspectorRow("recorder.text.x", "X", .number(percent(note.x, 0...1) { value in set { $0.x = value } }), spoken: "Across"),
                       InspectorRow("recorder.text.y", "Y", .number(percent(note.y, 0...1) { value in set { $0.y = value } }), spoken: "Down"),
                       InspectorRow("recorder.text.opacity", "Seen", .number(percent(note.opacity ?? 1, 0...1) { value in set { $0.opacity = value == 1 ? nil : value } }), spoken: "How strongly it is seen", help: "How strongly all of it is seen")]
        guard model.project.matte != nil || note.behind != nil else { return numbers }
        return numbers + [InspectorRow("recorder.text.behind", "Depth", .choice(.init(note.behind == nil ? "front" : "person", [.init("front", "In front"), .init("person", "Behind the person")]) { raw in
            set {
                $0.behind = raw == "person" ? .person : nil
                $0.size = min($0.size, $0.sizeMax)
            }
        }))]
    }

    private var times: PlayedTimes { PlayedTimes(model.project, startUs: note.startUs, endUs: note.endUs) }

    private var degrees: InspectorRow.Number {
        var number = InspectorRow.Number(note.turn ?? 0, in: -360...360, step: 1, words: NumberWords.degrees, move: { value in set { $0.turn = value == 0 ? nil : value } })
        number.isTyped = true
        return number
    }

    private var words: [InspectorRow.Choice.Option] {
        [.init("", "No word")] + note.text.split(whereSeparator: \.isWhitespace).enumerated().map { .init(String($0), String($1)) }
    }

    private var size: InspectorRow.Number {
        var size = InspectorRow.Number(note.size, in: 0.02...note.sizeMax, step: 0.001, words: { String(format: "%.1f %%", $0 * 100) }, move: { value in set { $0.size = value } })
        size.shownTimes = 100
        return size
    }

    private func set(_ change: @escaping (inout EditProject.TextNote) -> Void) { model.updateText(id, change) }

    private func mark(_ word: Int?) {
        model.edit([.setText(EditOp.SetText(id: id, accent: word.map { .some(EditProject.TextAccent(word: $0, color: note.accent?.color)) } ?? EditOp.OrNone.none))])
    }

    private func percent(_ value: Double, _ range: ClosedRange<Double>, _ write: @escaping (Double) -> Void) -> InspectorRow.Number {
        var number = InspectorRow.Number(value, in: range, step: 0.01, words: { "\(Int(($0 * 100).rounded())) %" }, move: write)
        (number.isTyped, number.shownTimes) = (true, 100)
        return number
    }

    /// A time of the source in tenths of a second.
    private func seconds(_ id: String, _ title: String, _ us: Int64, _ range: ClosedRange<Int64>, _ write: @escaping (Int64, inout EditProject.TextNote) -> Void) -> InspectorRow {
        var number = InspectorRow.Number(Double(us) / 1_000_000, in: Double(range.lowerBound) / 1_000_000...Double(range.upperBound) / 1_000_000, step: 0.1, words: { String(format: "%.1f s", $0) }, move: { value in
            set { write(Int64((value * 10).rounded() * 100_000), &$0) }
        })
        number.isTyped = true
        return InspectorRow("recorder.text.\(id)", title, .number(number))
    }
}
