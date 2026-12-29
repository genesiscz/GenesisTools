import AppKit
import Observation

/// The hand on a clip: the values that move and are not saved yet, and the still picture that shows them. A slider
/// asks for a still many times a second, one question runs at a time, and the newest values win. The movie follows when
/// the hand rests; until its first frame is there the still lies over it, so the picture is never older than the edit.
@MainActor
@Observable
final class ClipEdit {
    struct Draft: Equatable {
        let proposal: String
        var values: [String: ClipsValue]
    }

    /// The controls that a hand moves now.
    private(set) var draft: Draft?
    private(set) var picture: CGImage?
    /// The numbers of a condition that a hand moves, and the moments that would match them.
    struct Trial: Equatable {
        let effect: String
        var values: [String: ClipsValue]
        var say: String?
        var moments: [ClipsMoment]?
    }

    private(set) var trial: Trial?
    /// What can be taken on the picture, and the second it is true for.
    private(set) var marks: [ClipsMark] = []
    private(set) var marksSecond = -1.0
    /// The edit went on and the movie on screen is still the one before.
    private(set) var isAhead = false
    /// The picture on the stage does not show the newest change yet.
    private(set) var isBehind = false
    /// The thing on the picture has the arrow keys.
    var holdsMark = false
    /// The word that is being corrected on the timeline.
    var word: Int?
    /// The mistake that was corrected last, while it stands in more places.
    var correction: WordCorrection?
    /// A corrected word is corrected in every later clip of this streamer too.
    var keepsWords = false
    /// The words of a caption line before a person changed them, by the second at which it starts.
    var heard: [Double: String] = [:]
    /// Effects whose other controls are open, by their id.
    var opened: Set<String> = []
    /// The clip in each layout, small.
    private(set) var tiles: [String: CGImage] = [:]
    /// The second that all of them show; nil while they are drawn.
    private(set) var tilesSecond: Double?
    /// What a small picture cannot show at its second, in the words of the service.
    private(set) var tileNotes: [String: String] = [:]
    /// How long the last stills took from the question to the picture, in milliseconds.
    private(set) var timings: [Double] = []

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var clip: String?
    @ObservationIgnored private var second = 0.0
    @ObservationIgnored private var shown: ClipsAPI.Still.Params?
    /// The questions that are not answered yet. A second one goes out beside the first, and a third waits for one of the two.
    @ObservationIgnored private var asking: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var lastQuestion = 0
    @ObservationIgnored private var newestAnswer = 0
    @ObservationIgnored private var isStale = false
    @ObservationIgnored private var counting: Task<Void, Never>?
    @ObservationIgnored private var tileWork: Task<Void, Never>?
    /// Changes on their way to the service. The movie is up to date again when the last one was answered.
    @ObservationIgnored private var underway = 0
    /// The service has no stills: the window asks once and then works without them.
    @ObservationIgnored private var isMissing = false
    var isWithoutStills: Bool { isMissing }

    init(backend: ClipsBackend) { self.backend = backend }

    func open(_ id: String) {
        close()
        clip = id
    }

    func close() {
        asking.values.forEach { $0.cancel() }
        asking = [:]
        isStale = false
        isBehind = false
        tileWork?.cancel()
        clip = nil
        draft = nil
        hook = nil
        (item, captionsLook, idea) = (nil, nil, nil)
        trial = nil
        counting?.cancel()
        counting = nil
        picture = nil
        marks = []
        marksSecond = -1
        isAhead = false
        holdsMark = false
        word = nil
        correction = nil
        keepsWords = false
        heard = [:]
        shown = nil
        tiles = [:]
        tileNotes = [:]
        tilesSecond = nil
        opened = []
        underway = 0
    }

    // MARK: Values

    func value(_ param: ClipsParam, of proposal: ClipsProposal) -> ClipsValue? {
        if let draft, draft.proposal == proposal.id, let value = draft.values[param.id] { return value }
        return (proposal.values?[param.id] ?? nil) ?? param.default
    }

    func set(_ values: [String: ClipsValue], of proposal: String, at second: Double) {
        if draft?.proposal != proposal { draft = Draft(proposal: proposal, values: [:]) }
        draft?.values.merge(values) { _, new in new }
        moves()
        ask(second)
    }

    /// A hand that came back to where it began changed nothing.
    func drop() {
        guard draft != nil else { return }
        draft = nil
        ask(second)
    }

    // MARK: A look or an element

    /// What the Look page holds: values of one element, or a look for all captions. The still shows them, and nothing is saved.
    private(set) var item: ClipsAPI.Still.Item?
    private(set) var captionsLook: LookValue?

    func hold(_ id: String, _ values: [String: ClipsJSON], at second: Double) {
        (item, captionsLook) = (.init(id: id, values: values), nil)
        moves()
        ask(second)
    }

    /// The hand lost what it held, and nothing of it is saved.
    func drop(item second: Double) {
        guard item != nil else { return }
        (item, isAhead) = (nil, underway > 0)
        ask(second)
    }

    func hold(captions look: LookValue, at second: Double) {
        (captionsLook, item) = (look, nil)
        moves()
        ask(second)
    }

    /// An idea that is not in the clip yet, shown on it. Nothing is saved.
    private(set) var idea: String?

    func look(at idea: String?, second: Double) {
        guard idea != self.idea else { return }
        self.idea = idea
        ask(second)
    }

    // MARK: The condition

    func value(_ param: ClipsParam, of chance: ClipsChance) -> ClipsValue? {
        if let trial, trial.effect == chance.effect, let value = trial.values[param.id] { return value }
        return (chance.when?.values[param.id] ?? nil) ?? param.default
    }

    /// Counts the moments for other numbers. One question at a time, and the newest numbers win.
    func attempt(_ values: [String: ClipsValue], of effect: String) {
        if trial?.effect != effect { trial = Trial(effect: effect, values: [:]) }
        trial?.values.merge(values) { _, new in new }
        guard counting == nil else { return }
        counting = Task { [weak self, backend] in
            while let self, let asked = self.trial, let clip = self.clip, !Task.isCancelled {
                let answer = try? await backend.call(ClipsAPI.TryWhen.self, .init(clipId: clip, effect: asked.effect, values: asked.values))
                guard clip == self.clip, let now = self.trial else { break }
                if let answer, now.effect == asked.effect {
                    self.trial?.say = answer.when.say
                    self.trial?.moments = answer.moments
                }
                if now.effect == asked.effect, now.values == asked.values { break }
            }
            self?.counting = nil
        }
    }

    func leaveTrial() { trial = nil }

    /// A change of this window is on its way to the service.
    var isBusy: Bool { underway > 0 }

    func began() {
        underway += 1
        isAhead = true
        // The values that a hand has just let go stand on the picture already.
        if draft == nil, hook == nil, item == nil, captionsLook == nil { isBehind = true }
    }

    /// A hand has other values now than the picture shows.
    private func moves() { (isAhead, isCaughtUp, isBehind) = (true, false, true) }

    /// The service answered: the detail holds the values now. A hand that moved on meanwhile keeps its own.
    func ended(_ sent: Draft?, failed: Bool = false) {
        underway = max(0, underway - 1)
        if draft?.values == sent?.values || failed { draft = nil }
        if underway == 0 || failed { (item, captionsLook) = (nil, nil) }
        if failed, underway == 0 { isAhead = shown.map { $0.values != nil } ?? false }
        ask(second)
    }

    // MARK: The hook

    /// The words over the first seconds that are typed now; nil while the clip has what the field says.
    private(set) var hook: String?
    /// The ones on their way: a field that closes says "done" once more.
    @ObservationIgnored private var sentHook: String?

    func send(hook words: String) -> Bool {
        guard sentHook != words else { return false }
        sentHook = words
        return true
    }

    func type(hook words: String, at second: Double) {
        hook = words
        moves()
        ask(second)
    }

    /// The service has these words. A hand that typed on keeps its own.
    func leave(hook words: String) {
        sentHook = nil
        guard hook == words else { return }
        hook = nil
        if underway == 0 { ask(second) }
    }

    /// The still shows exactly the values under the hand.
    private(set) var isCaughtUp = true

    /// The first frame of a newer movie is on screen.
    func movieIsThere() {
        guard underway == 0, draft == nil, hook == nil, item == nil, captionsLook == nil else { return }
        (isAhead, isBehind) = (false, false)
    }

    // MARK: The still

    /// The picture at this second, with the values that move now. The service draws the one that was asked last, so nobody
    /// waits for a picture that is old already.
    func ask(_ second: Double) {
        self.second = second
        guard clip != nil, !isMissing else { return isBehind = false }
        isStale = true
        guard asking.count < 2 else { return }
        lastQuestion += 1
        let number = lastQuestion
        asking[number] = Task { [weak self] in
            await self?.askOnce(number)
            guard let self, !Task.isCancelled else { return }
            self.asking[number] = nil
            if self.isStale { self.ask(self.second) }
        }
    }

    private func askOnce(_ number: Int) async {
        isStale = false
        guard let clip else { return }
        var question = ClipsAPI.Still.Params(clipId: clip, atSec: (second * 100).rounded() / 100)
        if let hook { question.hook = hook } else if let item { question.item = item } else if let captionsLook { question.captions = captionsLook } else if let draft { (question.id, question.values) = (draft.proposal, draft.values) } else if let idea { question.id = idea }
        let began = ContinuousClock.now, second = second
        do {
            let answer = try await backend.call(ClipsAPI.Still.self, question)
            let image = await Self.read(answer.path)
            // The answer to a later question can come first.
            guard clip == self.clip, !Task.isCancelled, number > newestAnswer else { return }
            newestAnswer = number
            shown = question
            if let image { picture = image }
            marks = answer.marks ?? []
            marksSecond = second == self.second ? second : question.atSec ?? second
            if !isStale, number == lastQuestion {
                isCaughtUp = true
                // A change that the service has not answered is on no picture yet, unless a hand holds its values.
                if underway == 0 || question.values != nil || question.item != nil || question.captions != nil || question.hook != nil { isBehind = false }
            }
            let took = began.duration(to: .now)
            timings = (timings + [Double(took.components.seconds) * 1000 + Double(took.components.attoseconds) / 1e15]).suffix(50)
        } catch {
            // A newer picture took its place, and that one is on its way.
            guard clip == self.clip, !Task.isCancelled, number == lastQuestion, !isStale else { return }
            let failure = ClipsService.failure(error, of: "proposal.still")
            isMissing = failure.isUnknownMethod
            // Nothing newer comes, so what the window drew by itself stays the best picture only while the hand moves.
            (isCaughtUp, isBehind) = (true, false)
            HubPerf.log("clips: no still: \(failure.sentence) \(failure.detail)")
        }
    }

    /// The small pictures of the choices, one after the other, and only the ones that show more than words.
    func askForTiles(_ look: ClipsLook, at second: Double) {
        tileWork?.cancel()
        guard let clip, !isMissing else { return }
        let wanted = look.layout.options.filter { $0.blocked == nil }.map(\.id)
        tilesSecond = nil
        tileWork = Task { [weak self, backend] in
            for option in wanted {
                // The chosen one is the clip as it stands: worked out anew it could be another picture than the stage.
                let question = ClipsAPI.Still.Params(clipId: clip, look: option == look.layout.value ? nil : ["layout": .text(option)], atSec: second, width: 180)
                guard let answer = try? await backend.call(ClipsAPI.Still.self, question) else { continue }
                let image = await Self.read(answer.path)
                guard let self, self.clip == clip, !Task.isCancelled else { return }
                self.tiles[option] = image
                self.tileNotes[option] = answer.note
            }
            if !Task.isCancelled { self?.tilesSecond = second }
        }
    }

    /// The service may write the next still over this file, so its picture is decoded at once and off the main thread.
    static func read(_ path: String) async -> CGImage? {
        let span = HubPerf.begin("clips.still.decode", URL(fileURLWithPath: path).lastPathComponent, awaits: true)
        defer { span.end() }
        return await Task.detached(priority: .userInitiated) {
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)), let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
            return CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        }.value
    }
}
