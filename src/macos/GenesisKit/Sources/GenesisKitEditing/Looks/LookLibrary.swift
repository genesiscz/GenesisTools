import AppKit
import GenesisKitBase
import Observation

/// The style library for one use, as the two services answer it with the same methods (`styles.*`). An editor makes one with
/// the way to its own service, and its `StyleShelf` hands the calls on.
@MainActor
@Observable
public final class LookLibrary {
    /// Calls a method of the service: "styles.list" with its params, and the result.
    public typealias Ask = (_ method: String, _ params: LookValue) async throws -> LookValue

    public let use: LookUse
    /// nil until the first answer.
    public private(set) var styles: [LookStyle]?
    /// Why the last call failed, for the window to show in its own way.
    public private(set) var problem: Error?
    private var pictures: [Picture: CGImage] = [:]
    @ObservationIgnored private let ask: Ask
    /// The word of the pictures that `seen` asked for last.
    private var word: String?
    /// What to draw next, the ids by the word ("" is the fixed one).
    @ObservationIgnored private var wanted: [String: Set<String>] = [:]
    /// What was asked for already, so that a picture that cannot be drawn is not asked for at each step of a hand.
    @ObservationIgnored private var asked: Set<Picture> = []
    /// How long a failed picture stays asked for.
    @ObservationIgnored var retryAfter: Duration = .seconds(5)
    /// The words that have pictures, the one that was wanted last at the end. The fixed one ("") is not in it: it stays.
    @ObservationIgnored private var recent: [String] = []
    /// Enough for every window that shares a library; the pictures of a word that was wanted longer ago go.
    nonisolated static let mostWords = 8

    private struct Picture: Hashable {
        let id: String
        let revision: Int
        let word: String

        init(_ style: LookStyle, _ word: String) { (id, revision, self.word) = (style.id, style.revision, word) }
    }

    var pictureCount: Int { pictures.count }
    @ObservationIgnored private var drawing: Task<Void, Never>?
    /// Changes of the library so far. A list that was asked for before one of them is older than it, so it is asked again.
    @ObservationIgnored private var changes = 0

    public init(_ use: LookUse, ask: @escaping Ask) { (self.use, self.ask) = (use, ask) }

    public func load() async {
        await run {
            var seen = 0, answer: LookValue
            repeat {
                seen = self.changes
                answer = try await self.ask("styles.list", ["kind": "text", "use": .text(self.use.rawValue)])
            } while seen != self.changes
            self.styles = (answer["styles"]?.list ?? []).compactMap(LookStyle.init(row:))
            // A style that is gone, or was saved over, is never shown with these pictures again.
            let live = Set((self.styles ?? []).map { Picture($0, "") })
            let isLive = { (picture: Picture) in live.contains { $0.id == picture.id && $0.revision == picture.revision } }
            self.pictures = self.pictures.filter { isLive($0.key) }
            self.asked = self.asked.filter(isLive)
        }
    }

    /// The picture of a style: with the word of `seen` when it is drawn, else with the fixed one. A missing one is asked for
    /// together with all the others that the page wants now. `word` is for a library that several windows share.
    public func picture(of style: LookStyle, word: String? = nil) -> CGImage? {
        if let word = word ?? self.word, let picture = pictures[Picture(style, word)] {
            use(word)
            return picture
        }
        want(style, "")
        return pictures[Picture(style, "")]
    }

    /// These styles are on the screen and stand still: one call asks for all their pictures with this word. A note keeps its
    /// name and its line.
    public func seen(_ styles: [LookStyle], word: String?) {
        if self.word != word { self.word = word }
        guard use != .note, let word, !word.isEmpty else { return }
        for style in styles { want(style, word) }
    }

    private func want(_ style: LookStyle, _ word: String) {
        use(word)
        guard asked.insert(Picture(style, word)).inserted else { return }
        wanted[word, default: []].insert(style.id)
        if drawing == nil { drawing = Task { [weak self] in await self?.draw() } }
    }

    private func use(_ word: String) {
        guard !word.isEmpty, recent.last != word else { return }
        recent.removeAll { $0 == word }
        recent.append(word)
    }

    /// Not while a view is drawn, so only after new pictures arrived.
    private func drop() {
        while recent.count > Self.mostWords {
            let old = recent.removeFirst()
            pictures = pictures.filter { $0.key.word != old }
            asked = asked.filter { $0.word != old }
            wanted[old] = nil
        }
    }

    /// Saves a look as his own style and answers it. `over` is the own style that it replaces.
    public func save(_ look: LookValue, as title: String, over: LookStyle? = nil) async -> LookStyle? {
        var params: LookValue = ["kind": "text", "title": .text(title), "uses": .list([.text(use.rawValue)]), "look": look.bare]
        if let over { params = params.setting("id", to: .text(over.id)).setting("uses", to: nil) } else if let from = look["from.style"] { params = params.setting("basedOn", to: from) }
        return await one("styles.save", params)
    }

    /// Another name for an own style; its numbers stay as they were saved.
    public func rename(_ style: LookStyle, as title: String) async -> LookStyle? { await save(style.look, as: title, over: style) }

    public func copy(_ style: LookStyle, as title: String) async -> LookStyle? { await one("styles.copy", ["id": .text(style.id), "title": .text(title)]) }

    public func restore(_ style: LookStyle, revision: Int) async -> LookStyle? { await one("styles.restore", ["id": .text(style.id), "revision": .number(Double(revision))]) }

    /// Adds a font file to this Mac: what the service warns of, or nil when it refused (`problem`).
    public func addFont(path: String, licence: String, title: String) async -> [String]? {
        var params: LookValue = ["path": .text(path), "licence": .text(licence)]
        if !title.trimmingCharacters(in: .whitespaces).isEmpty { params = params.setting("title", to: .text(title)) }
        var warnings: [String]?
        await run { warnings = try await self.ask("styles.font.add", params)["warnings"]?.list?.compactMap(\.text) ?? [] }
        if warnings != nil { redraw() }
        return warnings
    }

    public func removeFont(_ family: String) async {
        await run { _ = try await self.ask("styles.font.remove", ["family": .text(family)]) }
        if problem == nil { redraw() }
    }

    /// A font came or went: a picture of a style that names it shows the letters of before, under the same revision.
    private func redraw() {
        let had = asked
        (pictures, asked) = ([:], [])
        for old in had {
            if let style = styles?.first(where: { $0.id == old.id && $0.revision == old.revision }) { want(style, old.word) }
        }
    }

    public func forget(_ style: LookStyle) async {
        await run {
            _ = try await self.ask("styles.forget", ["id": .text(style.id)])
            self.changes += 1
        }
        // A new read would take the failure away before a window showed it.
        if problem == nil { await load() }
    }

    private func one(_ method: String, _ params: LookValue) async -> LookStyle? {
        var style: LookStyle?
        await run { style = try await self.ask(method, params)["style"].flatMap(LookStyle.init(row:)) }
        if style != nil {
            changes += 1
            await load()
        }
        return style
    }

    private func run(_ call: () async throws -> Void) async {
        do {
            try await call()
            problem = nil
        } catch { problem = error }
    }

    /// A picture that failed can be asked for again, after a while: a tile that is drawn again asks at once.
    private func askAgain(_ failed: [(id: String, revision: Int)], _ word: String) {
        let wait = retryAfter
        Task { [weak self] in
            try? await Task.sleep(for: wait)
            self?.asked.subtract((self?.styles ?? []).filter { style in failed.contains { $0.id == style.id && $0.revision == style.revision } }.map { Picture($0, word) })
        }
    }

    private func draw() async {
        // The tiles of one page ask in the same moment.
        try? await Task.sleep(for: .milliseconds(30))
        // The fixed word first: it is there at once, also when nothing of this clip was drawn yet.
        guard let word = wanted.keys.min(), let ids = wanted.removeValue(forKey: word)?.sorted() else { return drawing = nil }
        // Not through `run`: `problem` says how the last thing that a person did went.
        // What was asked for: a style that is saved while its picture is drawn has another revision, and no picture yet.
        let before = Dictionary((styles ?? []).map { ($0.id, $0.revision) }, uniquingKeysWith: { first, _ in first })
        do {
            var params: LookValue = ["ids": .list(ids.map(LookValue.text))]
            if !word.isEmpty { params = params.setting("word", to: .text(word)) }
            let answer = try await ask("styles.pictures", params)
            let paths = (answer["pictures"]?.group ?? [:]).compactMapValues(\.text)
            let span = PerfSpans.begin("kit.looks.pictures", "\(paths.count) pictures", awaits: true)
            let images = await Task.detached { paths.compactMapValues { NSImage(contentsOfFile: $0)?.cgImage(forProposedRect: nil, context: nil, hints: nil) } }.value
            span.end()
            for style in styles ?? [] where before[style.id] == style.revision { if let image = images[style.id] { pictures[Picture(style, word)] = image } }
            drop()
        } catch {
            PerfLog.mark("editing.looks.pictures \(error.localizedDescription)")
            askAgain(ids.compactMap { id in before[id].map { (id, $0) } }, word)
        }
        drawing = nil
        if !wanted.isEmpty { drawing = Task { [weak self] in await self?.draw() } }
    }
}

public extension LookStyle {
    /// A row of `styles.list`; nil for a style that is no text.
    init?(row: LookValue) {
        guard let id = row["id"]?.text, let title = row["title"]?.text, let look = row["look"] else { return nil }
        let isOwn = row["owner"]?.text == "own", revision = Int(row["revision"]?.number ?? 1)
        // The library keeps the last ten.
        self.init(id: id, title: title, about: row["about"]?.text, isOwn: isOwn, revision: revision, basedOn: row["basedOn.id"]?.text, look: look,
                  earlier: isOwn ? Array((max(1, revision - 10)..<max(1, revision)).reversed()) : [])
    }

    /// The look as an edit keeps it: a copy that says which style and which revision it is.
    var copyForAnEdit: LookValue { look.setting("title", to: .text(title)).setting("from", to: ["style": .text(id), "revision": .number(Double(revision))]) }
}

extension LookValue {
    /// The look without its name and without where it came from.
    var bare: LookValue { setting("from", to: nil).setting("title", to: nil) }
}
