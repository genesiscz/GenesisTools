import AppKit
import GenesisKitEditing
import Observation

/// The page Studio: the videos that are made from sentences, and the open one. The service owns the script. This holds what
/// is chosen, what a person types, and the steps that ⌘Z takes back.
@MainActor
@Observable
final class StudioModel {
    /// A sentence while it is typed. Without a scene it is a new one.
    struct Draft: Equatable {
        let scene: String?
        var say: String
        /// How the voice says it, when the sentence has digits.
        var spoken: String?
        /// He wrote the spoken words himself, so they stay when he types on.
        var isSpokenOwn = false
    }

    struct Step { let title: String; var before: [StudioScene]; var after: [StudioScene] }
    typealias Edit = ([StudioScene]) -> [StudioScene]?

    let backend: ClipsBackend
    let player: ClipsPlayer
    let preview: ClipPreview
    let voices: StudioVoices
    let sound = Waveform(span: "clips.studio.sound")
    private let defaults: UserDefaults
    @ObservationIgnored var tell: (ClipsWindowModel.Notice) -> Void = { _ in }
    /// The made video opens in the clip editor.
    @ObservationIgnored var showClip: (String) -> Void = { _ in }

    private(set) var list: ClipsLoad<ClipsStudioList> = .idle
    private(set) var video: ClipsLoad<ClipsStudio> = .idle
    private(set) var openId: String?
    private(set) var rows: [StudioRow] = []
    /// The chosen row in the list of videos, for the keys.
    var chosenVideo: String?
    /// How many posters stand in a row of the list; the page says it.
    @ObservationIgnored var columns = 4
    var chosen: String?
    /// The part with the source stands open under the chosen sentence.
    var showsSource = false
    var draft: Draft?
    /// What the voice of the video can be asked for in a sentence, and the voice that was asked.
    var voiceCues: [SpeechCue] = []
    @ObservationIgnored var cuesVoice: ClipsStudio.Voice?
    /// Why the menus of the cues are not there. The sentence can be written and spoken without them.
    var cuesFailure: ClipsFailure?
    /// A sentence that was just taken out, with the key that brings it back.
    var takenOut: String?
    private(set) var isStarting = false
    /// The question that is typed for a new video, and its language.
    var wish = ""
    var wishLanguage: String { didSet { defaults.set(wishLanguage, forKey: Self.languageKey) } }
    /// The kind that a new video is made from (StudioModel+Kinds).
    var wishSeries: String { didSet { defaults.set(wishSeries, forKey: Self.seriesKey) } }
    /// The picture of each video in the list.
    private(set) var covers: [String: String] = [:]
    /// Why a page or a quote was not taken, beside its fields.
    var sourceFailure: String?
    var isReadingSource = false

    /// The pictures of the sentences, and the large one for the stage.
    private(set) var stills: [String: String] = [:]
    private(set) var large: [String: String] = [:]
    @ObservationIgnored private var marks: [String: String] = [:]
    @ObservationIgnored private var drawing: Task<Void, Never>?

    // The voices of this Mac and the load of a model (StudioModel+Voices).
    var voiceChoices: [ClipsStudio.VoiceChoice] = []
    /// The loads of voice models that run, by "<provider>/<model>". They go on when the video is left.
    var voiceLoads: [String: ClipsJob] = [:]
    /// The model whose load was asked for and has no job yet.
    var voiceAsked: String?
    var voiceFailure: ClipsFailure?
    /// The list of the voices could not be read.
    var voicesFailure: ClipsFailure?
    /// The Voices window was opened from here, so its changes are read when this window is in front again.
    @ObservationIgnored var opensVoices = false
    @ObservationIgnored var openVoicesWindow: (@escaping @MainActor (Error) -> Void) -> Void = { VoicesLaunch.open(failed: $0) }

    // What Claude does (StudioModel+Writer).
    var writing: Writing?
    /// Under the sentences: whether Claude may write them anew.
    var asksRewrite = false
    var writerFailure: ClipsFailure?

    /// A sheet over the video (StudioModel+Pictures).
    var sheet: Sheet?

    // What is made (StudioModel+Make).
    var bill: ClipsAPI.StudioMake.Bill?
    var question: (words: String, lost: [String])?
    var failure: ClipsFailure?
    var jobs: [String: ClipsJob] = [:]
    /// Jobs that a call named and that have not ended yet.
    var waiting: Set<String> = []
    var wantsMovie = false
    var isAsking = false
    var movie: (key: String, path: String, seconds: Double)?
    @ObservationIgnored var ended: Set<String> = []

    /// The last answer of the service, and the changes that it has not heard of.
    @ObservationIgnored private(set) var saved: ClipsStudio?
    @ObservationIgnored private var unsaved: [(id: Int, edit: Edit)] = []
    @ObservationIgnored private var saves = 0
    @ObservationIgnored private var line: Task<Void, Never>?
    /// What gives back a price that was not ordered, and how many of them are still on their way.
    @ObservationIgnored var takingBack: Task<Void, Never>?
    @ObservationIgnored var takeBacksLeft = 0
    private(set) var steps: [Step] = []
    private var undone: [Step] = []
    @ObservationIgnored private var turn = 0
    /// Sentences that a hand changed and that nobody has said yes to: their new words by video and sentence. It outlives the
    /// window, because the service may still find the old numbers in the new words.
    @ObservationIgnored private var changed: [String: String]
    /// Words that a page had before a change, so that ⌘Z brings the sign back with them.
    @ObservationIgnored private var proven: Set<String> = []
    private static let changedKey = "clips.studio.changed"
    private static let languageKey = "clips.studio.language"
    private static let seriesKey = "clips.studio.series"

    init(backend: ClipsBackend, player: ClipsPlayer, defaults: UserDefaults, voices: StudioVoices) {
        self.backend = backend
        self.player = player
        self.defaults = defaults
        self.voices = voices
        preview = ClipPreview(backend: backend, player: player, defaults: defaults)
        wishLanguage = defaults.string(forKey: Self.languageKey) ?? "en"
        wishSeries = defaults.string(forKey: Self.seriesKey) ?? "science"
        changed = defaults.dictionary(forKey: Self.changedKey) as? [String: String] ?? [:]
    }

    func can(_ method: String) -> Bool { backend.methods.contains(method) }
    /// The service answered and has no Studio. Before its first answer nobody knows that.
    var isMissing: Bool { !backend.methods.isEmpty && !can(ClipsAPI.StudioList.name) }
    var studio: ClipsStudio? { video.value }
    var row: StudioRow? { rows.first { $0.id == chosen } }
    var language: String { studio?.video.series.language ?? "en" }
    /// The licences that this kind of video takes.
    var licences: [String] { studio?.video.series.rules?.licences ?? ["public-domain", "cc0", "cc-by", "own"] }
    var isOpen: Bool { openId != nil }

    // MARK: Reading

    func read() async {
        async let all: Void = readList()
        async let one: Void = readVideo()
        _ = await (all, one)
        await findWriting()
    }

    private func readList() async {
        let span = HubPerf.begin("clips.studio.list", awaits: true)
        defer { span.end() }
        guard can(ClipsAPI.StudioList.name) else { return }
        if list.value == nil { list = .loading }
        do { list = .loaded(try await backend.call(ClipsAPI.StudioList.self, .init())) } catch {
            if list.value == nil { list = .failed(ClipsService.failure(error, of: ClipsAPI.StudioList.name)) }
        }
        if chosenVideo == nil { chosenVideo = list.value?.videos.first?.id }
    }

    func readVideo() async {
        let span = HubPerf.begin("clips.studio.video", openId ?? "", awaits: true)
        defer { span.end() }
        guard let id = openId else { return }
        turn += 1
        let own = turn
        do {
            let read = try await backend.call(ClipsAPI.StudioGet.self, .init(videoId: id))
            if own == turn, id == openId {
                take(read)
                await readVoices()
            }
        } catch {
            if own == turn, id == openId, video.value == nil { video = .failed(ClipsService.failure(error, of: ClipsAPI.StudioGet.name)) }
        }
    }

    func open(_ id: String) {
        HubMainBusy.measure("clips.studio.open")
        close()
        openId = id
        chosenVideo = id
        video = .loading
        Task {
            await readVideo()
            await findWriting()
        }
    }

    /// The first picture of a video, for the list. A video without a sentence has none.
    func drawCover(_ video: ClipsStudioList.Row) async {
        guard covers[video.id] == nil, video.sentences > 0, can(ClipsAPI.StudioStill.name), let read = try? await backend.call(ClipsAPI.StudioGet.self, .init(videoId: video.id)),
              let first = read.video.scenes.first else { return }
        let span = HubPerf.begin("clips.studio.cover", video.id, awaits: true)
        defer { span.end() }
        covers[video.id] = try? await backend.call(ClipsAPI.StudioStill.self, .init(videoId: video.id, scene: first.id, width: Self.small)).path
    }

    /// Esc: first what is open over the sentences, then the video. False when there is nothing to leave.
    func goBack() -> Bool {
        guard isOpen else { return false }
        if draft != nil { draft = nil } else if asksRewrite { asksRewrite = false } else if bill != nil { bill = nil } else if question != nil { question = nil } else if showsSource { showsSource = false } else { close() }
        return true
    }

    /// Back to the list, and what is typed is kept first.
    func leave() {
        guard draft != nil else { return close() }
        save()
        Task {
            await settled()
            close()
        }
    }

    func close() {
        guard openId != nil else { return }
        // Before anything of the video goes: its price sheet closes with it.
        if case .make(let order) = sheet { takeBack(order, isClosing: true) }
        drawing?.cancel()
        drawing = nil
        left()
        openId = nil
        video = .idle
        saved = nil
        unsaved = []
        (rows, steps, undone) = ([], [], [])
        (chosen, draft, takenOut, bill, question, failure, sourceFailure) = (nil, nil, nil, nil, nil, nil, nil)
        (stills, large, marks, jobs) = ([:], [:], [:], [:])
        (showsSource, wantsMovie, isAsking) = (false, false, false)
        waiting = []
        (voiceFailure, voicesFailure) = (nil, nil)
        (writing, asksRewrite, writerFailure) = (nil, false, nil)
        sheet = nil
    }

    /// Another page has the player now, so the movie is loaded again when this one comes back.
    func left() {
        player.pause()
        voices.stop()
        preview.close()
        sound.cancel()
        movie = nil
    }

    /// A new video from a question. Another language than the one of the series needs a voice that speaks it.
    func start(_ question: String, language: String) {
        let words = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, !isStarting, can(ClipsAPI.StudioNew.name) else { return }
        isStarting = true
        HubMainBusy.measure("clips.studio.new")
        let known = ["en", "cs", "sk"].contains(language), voice = known ? nil : StudioVoices.installed(for: language).first?.name
        Task {
            defer { isStarting = false }
            do {
                let span = HubPerf.begin("clips.studio.new", language, awaits: true)
                defer { span.end() }
                let made = try await backend.call(ClipsAPI.StudioNew.self, .init(question: words, series: wishedKind?.id, language: language, voice: voice))
                close()
                openId = made.video.id
                chosenVideo = made.video.id
                wish = ""
                take(made)
                await readVoices()
                await readList()
            } catch {
                say(error, of: ClipsAPI.StudioNew.name)
            }
        }
    }

    func startWish() {
        start(wish, language: wishLanguage)
    }

    /// Three questions that a short video can answer, in the language of the video.
    /// The question at this place was asked before, in any of the languages.
    static func isAsked(_ place: Int, in asked: [String]) -> Bool { known.values.contains { asked.contains($0[place]) } }
    static func questions(in language: String) -> [String] { known[language] ?? known["en"] ?? [] }
    private static let known = [
        "en": ["Why is Venus hotter than Mercury?", "How heavy is a cloud?", "Why does ice float on water?"],
        "cs": ["Proč je Venuše teplejší než Merkur?", "Kolik váží mrak?", "Proč led plave na vodě?"],
        "sk": ["Prečo je Venuša teplejšia ako Merkúr?", "Koľko váži oblak?", "Prečo ľad pláva na vode?"],
        "de": ["Warum ist die Venus heißer als der Merkur?", "Wie schwer ist eine Wolke?", "Warum schwimmt Eis auf Wasser?"],
    ]

    func say(_ error: Error, of method: String) { tell(.init(ClipsService.failure(error, of: method))) }

    /// An answer of the service. What it has not heard of yet stays on top of it.
    func take(_ next: ClipsStudio) {
        guard next.video.id == openId, next.video.revision >= saved?.video.revision ?? 0 else { return }
        note(next, after: saved)
        saved = next
        show()
        drawPictures()
        Task { await readMovie() }
    }

    private func show() {
        let span = HubPerf.begin("clips.studio.rows", "\(saved?.video.scenes.count ?? 0)")
        defer { span.end() }
        guard let saved else { return }
        let scenes = unsaved.reduce(saved.video.scenes) { $1.edit($0) ?? $0 }, shown = saved.with(scenes)
        let next = scenes.enumerated().map { index, scene in StudioRow(scene, number: index + 1, of: shown, isNew: changed[key(scene)] == scene.say) }
        for (scene, row) in zip(scenes, next) where row.sign == .proved { proven.insert(proofName(scene, shown)) }
        if shown != video.value { video = .loaded(shown) }
        if next != rows { rows = next }
        if chosen == nil || !rows.contains(where: { $0.id == chosen }) { chosen = rows.first?.id }
    }

    // MARK: No old sign on new words

    private func key(_ scene: StudioScene) -> String { "\(openId ?? "")/\(scene.id)" }
    private func facts(_ scene: StudioScene, _ studio: ClipsStudio) -> [String] {
        scene.claims.flatMap(\.facts).compactMap { id in studio.video.facts.first { $0.id == id } }.map { "\($0.source) \($0.quote)" }
    }
    private func proofName(_ scene: StudioScene, _ studio: ClipsStudio) -> String { ([key(scene), scene.say] + facts(scene, studio)).joined(separator: "\n") }

    /// New words lose their green sign until a page or a person says yes to them. The service alone cannot know it: a "not"
    /// that somebody puts into a sentence changes none of its numbers.
    private func note(_ next: ClipsStudio, after last: ClipsStudio?) {
        let before = changed
        for scene in next.video.scenes {
            let name = key(scene)
            if next.check.scenes.first(where: { $0.scene == scene.id })?.yes != nil {
                changed[name] = nil
            } else if let last, let old = last.video.scenes.first(where: { $0.id == scene.id }) {
                if facts(old, last) != facts(scene, next) { changed[name] = nil } else if old.say != scene.say {
                    changed[name] = proven.contains(proofName(scene, next)) ? nil : scene.say
                }
            }
        }
        if changed != before { defaults.set(changed, forKey: Self.changedKey) }
    }

    // MARK: Changing sentences

    /// The page shows the change at once. When somebody else saved meanwhile, it is made again on the newer script.
    func change(_ title: String, _ edit: @escaping Edit) {
        guard can(ClipsAPI.StudioSet.name) else { return tell(.init(.newerService("Changing a sentence"))) }
        // Its sentences would take the place of the change without a word.
        guard writing?.kind != .write else { return tell(.init(text: "Claude is writing this video. Stop it to change the sentences yourself.")) }
        guard let before = studio?.video.scenes, let after = edit(before), after != before else { return }
        HubMainBusy.measure("clips.studio.change")
        // Somebody else changed something since the last step, so no older step can be taken back any more.
        if let last = steps.last, last.after.map(\.content) != before.map(\.content) { steps = [] }
        steps.append(Step(title: title, before: before, after: after))
        (undone, isMixed) = ([], false)
        takenOut = nil
        put(edit)
    }

    /// Somebody else changed sentences while a change of this window was on its way. What Undo and Redo know is older than that.
    @ObservationIgnored private var isMixed = false

    /// `isWhole`: it puts a whole script in the place of the one that is there.
    private func put(isWhole: Bool = false, _ edit: @escaping Edit) {
        saves += 1
        let own = saves, last = line
        unsaved.append((own, edit))
        show()
        line = Task {
            await last?.value
            await send(own, isWhole: isWhole, edit)
        }
    }

    private func send(_ own: Int, isWhole: Bool, _ edit: Edit) async {
        defer {
            unsaved.removeAll { $0.id == own }
            show()
        }
        for isSecond in [false, true] {
            guard let id = openId, let now = saved, let scenes = edit(now.video.scenes) else { return }
            do {
                let span = HubPerf.begin("clips.studio.save", id, awaits: true)
                defer { span.end() }
                let answer = try await backend.call(ClipsAPI.StudioSet.self, .init(videoId: id, revision: now.video.revision, change: .init(scenes: scenes.map(\.input))))
                unsaved.removeAll { $0.id == own }
                if own == saves, !isMixed { stands(answer.video.scenes) }
                return take(answer)
            } catch {
                if !isSecond, let newer = try? await backend.call(ClipsAPI.StudioGet.self, .init(videoId: id)), newer.video.revision != now.video.revision {
                    let isOther = newer.video.scenes.map(\.content) != now.video.scenes.map(\.content)
                    if isOther { isMixed = true }
                    take(newer)
                    if isWhole, isOther { return othersChanged() }
                    continue
                }
                if own == saves, !steps.isEmpty { steps.removeLast() }
                return say(error, of: ClipsAPI.StudioSet.name)
            }
        }
    }

    /// Claude wrote the sentences over these. One Undo brings them back; its pages and facts stay.
    func wrote(after before: [StudioScene]) {
        guard let now = studio?.video.scenes, now.map(\.content) != before.map(\.content) else { return }
        steps.append(Step(title: "What Claude Wrote", before: before, after: now))
        (undone, takenOut) = ([], nil)
    }

    /// The service puts some things in order, such as a cue that was typed into the caption. Undo and Redo go on from what it saved.
    private func stands(_ scenes: [StudioScene]) {
        if !steps.isEmpty { steps[steps.count - 1].after = scenes }
        if !undone.isEmpty { undone[undone.count - 1].before = scenes }
    }

    /// For tests: everything that was changed is saved.
    func settled() async { await line?.value }

    var undoTitle: String? { steps.last.map { "Undo \($0.title)" } }
    var stepCount: Int { steps.count }
    var redoTitle: String? { undone.last.map { "Redo \($0.title)" } }

    func undo() {
        guard writing?.kind != .write else { return tell(.init(text: "Claude is writing this video. Stop it to undo a change.")) }
        guard let step = steps.popLast() else { return }
        HubMainBusy.measure("clips.studio.undo")
        undone.append(step)
        go(from: step.after, to: step.before)
    }

    func redo() {
        guard writing?.kind != .write else { return tell(.init(text: "Claude is writing this video. Stop it to redo a change.")) }
        guard let step = undone.popLast() else { return }
        HubMainBusy.measure("clips.studio.redo")
        steps.append(step)
        go(from: step.before, to: step.after)
    }

    private func go(from: [StudioScene], to: [StudioScene]) {
        draft = nil
        takenOut = nil
        guard studio?.video.scenes.map(\.content) == from.map(\.content) else { return othersChanged() }
        let back = to.first { scene in !from.contains { $0.id == scene.id } }?.id
        put(isWhole: true) { _ in to }
        if let back { chosen = back }
    }

    private func othersChanged() {
        (steps, undone) = ([], [])
        tell(.init(text: "Somebody else changed the script since then, so it stays as it is."))
    }

    // MARK: Pictures

    /// One after the other, the chosen sentence first. The service answers a picture that it has drawn before at once.
    func drawPictures() {
        guard drawing == nil, can(ClipsAPI.StudioStill.name) else { return }
        drawing = Task {
            defer { drawing = nil }
            while !Task.isCancelled, let video = openId, let next = nextPicture() {
                let name = "\(next.scene)-\(next.width)"
                marks[name] = next.mark
                let span = HubPerf.begin("clips.studio.still", next.scene, awaits: true)
                defer { span.end() }
                guard let path = try? await backend.call(ClipsAPI.StudioStill.self, .init(videoId: video, scene: next.scene, width: next.width)).path, video == openId else { continue }
                if next.width == Self.small { stills[next.scene] = path } else { large[next.scene] = path }
            }
        }
    }

    private static let small = 360
    private static let big = 720

    private func nextPicture() -> (scene: String, width: Int, mark: String)? {
        guard let saved else { return nil }
        let all = saved.video.scenes, first = all.filter { $0.id == chosen }
        let wanted = (first + all.filter { $0.id != chosen }).map { ($0, Self.small) } + first.map { ($0, Self.big) }
        for (scene, width) in wanted {
            let parts = saved.needs.filter { $0.scene == scene.id && $0.part != "voice" }.compactMap(\.path)
            let mark = ([scene.shotsMark, scene.sayAs ?? scene.say] + parts + saved.video.found.map(\.file.sha)).joined(separator: "\n")
            if marks["\(scene.id)-\(width)"] != mark { return (scene.id, width, mark) }
        }
        return nil
    }
}
