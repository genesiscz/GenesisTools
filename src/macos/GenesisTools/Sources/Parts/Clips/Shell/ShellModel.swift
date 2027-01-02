import AppKit
import Observation

/// The window around every page: the place in front, what is open over it, the clip on the stage and what a person decided
/// about it. The clip editor keeps its own model (`work`), and this one opens a clip in it.
@MainActor
@Observable
final class ShellModel {
    enum Place: Hashable {
        case today, browse, clips, compilations, studio, posting, looks, streamer(String)

        static let fixed: [Place] = [.today, .browse, .clips, .compilations, .studio, .posting, .looks]
        var title: String {
            switch self {
            case .today: "Today"
            case .browse: "Browse"
            case .clips: "Clips"
            case .compilations: CompilationModel.place
            case .studio: "Studio"
            case .posting: "Posting"
            case .looks: "Looks"
            case .streamer(let slug): slug
            }
        }
    }

    /// A page that a person opened from a place. The side list steps back for it, and Esc goes home.
    enum Inner: Hashable { case clip(String), text(String), recording(String) }

    /// A step that ⌘Z takes back.
    struct Step {
        /// The clip, or a moment of the recording in front that was skipped.
        let id: String
        var isMoment = false
        var before = ClipCard.Stage.new
        var after = ClipCard.Stage.new
        /// A question of Today that was answered, with the call that takes it back.
        var answer: ClipsAsk.Answer?
        /// A level of a moment before and after.
        var rating: Rating?
    }

    struct Rating: Equatable {
        let before: ClipsLevelName?
        let after: ClipsLevelName?
        /// D, which is low and goes on; its undo has its own word.
        var isSkip = false
    }

    /// What the wall shows. A clip that somebody cut by hand has no reason, and that is a place of its own.
    enum Filter: Hashable { case all, reason(ClipsReason), byHand }

    let work: ClipsWindowModel
    let choices: ShellChoices
    let attention = ShellAttention()
    let sounds = ClipsSounds()
    let panel: WorkModel
    let posting: PostingModel
    let looks: LooksModel
    let studio: StudioModel
    let compilations: CompilationModel
    let browse: BrowseModel
    /// The same lists for the tab of a streamer's page, so that Browse keeps what it shows.
    let viewers: BrowseModel
    let drawing: StageDrawing
    private(set) var place = Place.today { didSet { noteArea() } }
    private(set) var inner: Inner? { didSet { noteArea() } }

    /// Every stall and dropped frame line names the screen (GenesisKit PerfContext). Never a name: a streamer's page is
    /// "streamer" and a clip is "clip".
    private func noteArea() {
        let page = switch inner {
        case .clip: "clip"
        case .text: "text"
        case .recording: "recording"
        case nil: if case .streamer = place { "streamer" } else { place.title }
        }
        PerfContext.area = "clips › \(page)"
    }
    var isListHidden = false { didSet { if isListHidden != oldValue { HubMainBusy.measure("clips.shell.list") } } }
    /// The panel over the page that lists what runs.
    var showsWork = false { didSet { if showsWork, !oldValue { HubMainBusy.measure("clips.work.open") } } }

    var today: ClipsLoad<ClipsToday> = .idle
    var clips: ClipsLoad<[ClipCard]> = .idle
    var streamers: [ClipsStreamerRow] = []
    /// Files of clips that this version cannot read.
    var unreadable: [ClipsToday.Unreadable] = []
    var counts: ClipsCounts?
    var activity = ClipsWork.none {
        didSet {
            recording?.thumbnails.isHeld = activity.paused
            if work.isHeld != activity.paused { work.isHeld = activity.paused }
        }
    }
    /// ⌘F puts the keyboard into the field of the wall.
    var findRequests = 0
    /// The reason that the wall shows alone, and the word it is searched for.
    var filter = Filter.all {
        didSet {
            guard filter != oldValue else { return }
            HubMainBusy.measure("clips.wall.filter")
            stageFollowsWall()
        }
    }
    var query = "" { didSet { if query != oldValue { stageFollowsWall() } } }

    private(set) var chosen: String? { didSet { light() } }
    /// What a person decided and the service has not said yet, so that a late answer never puts an old word back.
    var decided: [String: ClipCard.Stage] = [:]
    var steps: [Step] = []
    var undone: [Step] = []
    /// Questions of Today that he sent away.
    var putOff: Set<String> = []
    /// The next clip comes after the stamp; another key stroke does not wait for it.
    @ObservationIgnored var following: Task<Void, Never>?
    /// What each preparation does now, by its job.
    @ObservationIgnored var madeSteps: [String: String] = [:]
    /// The newest read of each page wins.
    @ObservationIgnored var reads: [String: Int] = [:]
    @ObservationIgnored private var playing: String?
    /// The recording that is open, also while one of its clips is changed.
    private(set) var recording: RecordingModel?
    /// A clip that was just cut, and what stood in front when it was.
    @ObservationIgnored var awaited: (clip: String, front: String)?

    var backend: ClipsBackend { work.backend }
    var player: ClipsPlayer { work.player }

    init(work: ClipsWindowModel) {
        self.work = work
        choices = ShellChoices(defaults: work.defaults)
        putOff = Self.savedPutOff(work.defaults)
        panel = WorkModel(backend: work.backend) { [weak work] in work?.jobs ?? [] }
        posting = PostingModel(backend: work.backend)
        drawing = StageDrawing(backend: work.backend)
        looks = LooksModel(backend: work.backend, effects: work.effects)
        studio = StudioModel(backend: work.backend, player: work.player, defaults: work.defaults, voices: StudioVoices(silent: work.player.silent))
        compilations = CompilationModel(backend: work.backend, player: work.player)
        browse = BrowseModel(backend: work.backend)
        viewers = BrowseModel(backend: work.backend)
        for model in [browse, viewers] { wire(model) }
        studio.tell = { [weak work] in work?.notice = $0 }
        studio.showClip = { [weak self] in self?.open(clip: $0) }
        compilations.tell = { [weak work] in work?.notice = $0 }
        compilations.untell = { [weak work] path in if work?.notice?.link == .reveal(path) { work?.notice = nil } }
        compilations.showClip = { [weak self] in self?.open(clip: $0) }
        compilations.showInVideo = { [weak self] in self?.open(clip: $0, in: $1) }
        compilations.editMovie = { [weak work] in work?.openInEditor(movie: $0) }
        work.onReturn = { [weak compilations] in compilations?.returned() }
        compilations.postClip = { [weak self] in self?.open(text: $0) }
        compilations.nameOf = { [weak work] in work?.streamerName($0) ?? $0 }
        compilations.isInFront = { [weak self] in self.map { $0.place == .compilations && $0.inner == nil } ?? false }
        compilations.movieOf = { [weak work] id in work?.overview.value?.clips.first { $0.id == id }?.movie }
        compilations.drawWhole = { [weak self] in self?.drawing.look(at: $0, isHeld: self?.activity.paused ?? false) }
        compilations.cards = { [weak self] in self?.clips.value ?? self?.today.value?.clips ?? [] }
        looks.tell = { [weak work] in work?.notice = .init($0) }
        posting.tell = { [weak work] in work?.notice = .init($0) }
        panel.tell = { [weak work] in work?.notice = .init($0) }
        work.around = .init(card: { [weak self] in
            guard let self, case .clip(let id) = self.inner, var card = self.card(id) else { return nil }
            card.stage = self.stage(of: card)
            return card
        }, decide: { [weak self] next in
            guard let self, case .clip(let id) = self.inner else { return }
            self.decide(id, next)
        })
        drawing.drawn = { [weak self] in Task { await self?.readPage() } }
        attention.onHidden = { [weak work] in work?.player.pause() }
        posting.onOut = { [weak self] in self?.sound(.whoosh) }
        // He raises the spending limit in a terminal, and the price and its key wait here for that.
        attention.onFront = { [weak self] in
            guard let self, self.place == .studio else { return }
            Task { await self.studio.readVideo() }
        }
        posting.accounts = { [weak self] in self?.work.overview.value?.channels ?? [] }
        posting.openText = { [weak self] in self?.open(text: $0, at: $1) }
        work.goToKeys = { [weak self] in if let self { ClipsSettings.show(self, tab: .keys) } }
        work.goToPost = { [weak self] in self?.open(text: $0) }
        work.goOn = { [weak self] in self?.panel.pause(false) }
        work.goToEffect = { [weak self] id in
            guard let self else { return }
            let group = self.looks.rows.first { $0.id == id }?.group
            (self.looks.tab, self.looks.group) = (group == "sound" ? .sounds : .effects, group == "guards" ? group : nil)
            self.looks.choose(id)
            self.go(.looks)
        }
        work.isHeardByPage = { [weak self] in self?.text?.hear($0) == true || self?.posting.hears($0) == true }
        work.goToRecording = { [weak self] in self?.open(recording: $0, at: $1) }
        let own = work.backend.onSignal
        work.backend.onSignal = { [weak self] signal in
            own?(signal)
            self?.hear(signal)
        }
    }

    func start() {
        today = .loading
        work.start()
    }

    // MARK: Places

    private func wire(_ model: BrowseModel) {
        model.tell = { [weak work] in work?.notice = $0 }
        model.isMuted = { [weak self] in self.map { $0.player.muted || $0.player.silent } ?? true }
        model.showClip = { [weak self] in self?.open(clip: $0) }
        model.showRecording = { [weak self] in self?.open(recording: $0) }
        model.showVideo = { [weak self] id in
            self?.go(.compilations)
            self?.compilations.open(id)
        }
    }

    /// The lists of a site that a person has in front of him, which the keys go to.
    var browsing: BrowseModel? {
        guard inner == nil, recording == nil else { return nil }
        if place == .browse { return browse }
        if case .streamer = place, person?.tab == .viewers { return viewers }
        return nil
    }

    func go(_ next: Place) {
        showsWork = false
        guard next != place || inner != nil else {
            if place == .studio { studio.leave() }
            if place == .compilations { compilations.leave() }
            return
        }
        HubMainBusy.measure("clips.shell.go")
        leaveInner()
        if place == .studio { studio.left() }
        if place == .compilations { compilations.left() }
        place = next
        chosen = nil
        posting.picked = nil
        Task { await readPage() }
        chooseFirst()
    }

    /// The part of the page in front that a launch names.
    func show(face name: String) {
        if let tab = StreamerModel.Tab.allCases.first(where: { $0.rawValue.lowercased() == name }) { person?.tab = tab }
        if let face = PostingModel.Face.allCases.first(where: { $0.rawValue.lowercased() == name }) { posting.face = face }
        if let tab = LooksModel.Tab.allCases.first(where: { $0.rawValue.lowercased() == name }) { looks.tab = tab }
        if place == .compilations { compilations.show(face: name) }
    }

    /// What a launch or a link asks for. The names of the old window still open the page that took their place.
    func show(_ request: ClipsRequest) {
        if let place = request.goes { go(place) }
        if let input = request.browse {
            go(.browse)
            browse.field = input
            Task { await browse.submit() }
        }
        if let video = request.video {
            go(.studio)
            studio.open(video)
        }
        switch request.place {
        case .clip(let id):
            guard let parts = request.inVideo?.split(separator: ":").map(String.init), parts.count == 2 else { return open(clip: id) }
            go(.compilations)
            compilations.show(face: "open:\(parts[0]):\(parts[1])")
            Task { if let shape = await compilations.shape(of: parts[1], in: parts[0]) { open(clip: id, in: shape) } else { open(clip: id) } }
        case .recording(let id): open(recording: id)
        case .streamer(let slug): go(.streamer(slug))
        case .channel: go(.posting)
        case .effects: go(.looks)
        case .ready: go(.today)
        case nil: break
        }
    }

    /// `shape`: the shape of the video that it is opened from.
    func open(clip id: String, in shape: ClipShape? = nil) {
        if let card = card(id), card.gone != nil { return refuse(card, "changed") }
        // A video of clips is no clip: its page is where it is changed, and the editor of a clip shows an upright picture.
        if let video = CompilationModel.video(of: id) {
            go(.compilations)
            return compilations.open(video)
        }
        HubMainBusy.measure("clips.shell.openClip")
        player.pause()
        playing = nil
        inner = .clip(id)
        work.open(clip: id, in: shape)
    }

    /// The time that a card was carried to, for the page of the text.
    private(set) var wishedTime: Date?

    /// The words of a clip's post. What was typed stays while the window is open, also when a person looks at another page.
    private(set) var text: PublishModel?
    @ObservationIgnored private(set) var texts: [String: PublishModel] = [:]

    /// Words that were typed in the last moment, here or in the editor.
    var hasUnsavedWords: Bool { !work.unsavedTitles.isEmpty || texts.values.contains(where: \.hasUnsaved) || studio.owesTakeBack }

    func saveWords() async {
        await work.saveTitles()
        for post in texts.values { await post.saveWords() }
        await studio.takeBackBeforeQuit()
    }

    /// The page of the text was opened from the editor of this clip.
    @ObservationIgnored private var editorBehind: String?

    func open(text id: String, at time: Date? = nil) {
        guard let card = card(id) else {
            // A clip that was opened by its name can be in no list that was read yet.
            Task {
                await readClips()
                if self.card(id) == nil { work.notice = .init(text: "This clip is not here any more.", isError: true) } else { open(text: id, at: time) }
            }
            return
        }
        guard card.ready else { return refuse(card, "posted") }
        HubMainBusy.measure("clips.shell.openText")
        editorBehind = inner == .clip(id) ? id : nil
        // The editor played its own movie; the stage of this page has the finished clip.
        if editorBehind != nil {
            work.leave()
            chosen = id
            show(id, plays: false)
        }
        player.pause()
        // The time of a late post is over: the next usual one stands in for it.
        let time = time.flatMap { PublishModel.times(now: .now, wished: $0).contains($0) ? $0 : PublishModel.times(now: .now, wished: nil).first }
        wishedTime = time
        let known = texts[id].flatMap { $0.isSent ? nil : $0 }
        // One that was opened before there was an account knows none.
        if let known, known.channels.isEmpty, let all = work.overview.value?.channels, !all.isEmpty { known.join(all) }
        let post = known ?? PublishModel(backend: backend, clip: id, title: card.title, poster: card.still, streamer: card.streamer, channels: work.overview.value?.channels ?? [])
        texts[id] = post
        text = post
        if let time { post.set(time: time) }
        if known == nil { post.load() } else { post.refresh() }
        inner = .text(id)
    }

    /// `asked`: the moment that was pressed, by its id.
    func open(recording id: String, at second: Double? = nil, moment asked: String? = nil) {
        HubMainBusy.measure("clips.shell.openRecording")
        leaveInner()
        player.pause()
        playing = nil
        chosen = nil
        let own = RecordingModel(id: id, backend: backend, player: player, known: work.overview.value?.recordings.first { $0.id == id })
        own.tell = { [weak work] in work?.notice = .init($0) }
        own.thumbnails.isHeld = activity.paused
        own.onMade = { [weak self, weak own] clip in
            guard let self, let own else { return }
            self.awaited = (clip, own.front)
            self.takeMade()
            Task { await self.readClips() }
        }
        own.choice = MomentChoice.read(work.defaults, recording: id)
        own.keep = { [weak work] in if let work { $0.write(work.defaults, recording: id) } }
        recording = own
        inner = .recording(id)
        Task {
            async let cards: Void = readClips()
            async let page: Void = own.read()
            async let stream: Void = own.openStream()
            _ = await (cards, page)
            if recording === own, chosen == nil, !own.isInFront { begin(own, at: second, moment: asked) }
            await stream
        }
    }

    /// Back to where this page was opened: the editor of the clip, the recording it is from, else the place, with the same
    /// clip on the stage.
    func close() {
        guard inner != nil else { return }
        if let clip = editorBehind {
            editorBehind = nil
            Task { await text?.saveWords() }
            return open(clip: clip)
        }
        if let recording, inner != .recording(recording.id) {
            HubMainBusy.measure("clips.shell.close")
            player.pause()
            work.leave()
            inner = .recording(recording.id)
            if let id = chosen { show(id, plays: false) }
            Task { await readPage() }
            return
        }
        HubMainBusy.measure("clips.shell.close")
        leaveInner()
        if let id = chosen { show(id, plays: false) }
        Task { await readPage() }
    }

    private func leaveInner() {
        guard inner != nil else { return }
        player.pause()
        work.leave()
        playing = nil
        editorBehind = nil
        inner = nil
        recording?.thumbnails.forget()
        recording = nil
        steps.removeAll(where: \.isMoment)
        undone.removeAll(where: \.isMoment)
        if place == .studio { studio.left() }
        if place == .compilations { compilations.left() }
    }

    /// The streamer whose page is in front.
    private(set) var person: StreamerModel?

    func readPerson(_ slug: String) async {
        let span = HubPerf.begin("clips.streamer.open", slug, awaits: true)
        defer { span.end() }
        let model = person?.slug == slug ? person : nil
        let own = model ?? StreamerModel(slug: slug, backend: backend)
        if model == nil {
            own.tell = { [weak work] in work?.notice = .init($0) }
            person = own
        }
        async let cards: Void = readClips()
        async let page: Void = own.read(work.overview.value, row: streamers.first { $0.slug == slug })
        _ = await (cards, page)
        if place == .streamer(slug), inner == nil { chooseFirst() }
    }

    /// Opens a clip with the question where the camera stands.
    func setCamera(on clip: String) {
        open(clip: clip)
        Task { [weak self] in
            for _ in 0..<100 where self?.work.clip.value == nil { try? await Task.sleep(for: .milliseconds(100)) }
            self?.work.pointAtWebcam()
        }
    }

    func neverCutOut(_ slug: String, _ never: Bool) {
        HubMainBusy.measure("clips.streamer.cutOut")
        Task {
            do {
                let span = HubPerf.begin("clips.streamer.cutOut", slug, awaits: true)
                defer { span.end() }
                try await backend.run("streamer.cutout", ["streamer": .text(slug), "never": .flag(never)])
                await readPage()
            } catch {
                work.notice = .init(ClipsService.failure(error, of: "streamer.cutout"))
            }
        }
    }

    func nameClippers(_ slug: String, _ shown: Bool) {
        HubMainBusy.measure("clips.streamer.clippers")
        Task {
            do {
                let span = HubPerf.begin("clips.streamer.clippers", slug, awaits: true)
                defer { span.end() }
                try await backend.run("compilation.clippers", ["streamer": .text(slug), "shown": .flag(shown)])
                await readPage()
            } catch {
                work.notice = .init(ClipsService.failure(error, of: "compilation.clippers"))
            }
        }
    }

    // MARK: The clip on the stage

    /// The clips of the page in front, in the order the keys walk them.
    var order: [ClipCard] {
        if let recording { return (clips.value ?? today.value?.clips ?? []).filter { $0.recordingId == recording.id }.sorted { ($0.atSec ?? 0) < ($1.atSec ?? 0) } }
        return switch place {
        case .today: today.value.map { $0.clips.isEmpty ? kept.isEmpty ? $0.streams.flatMap(\.unmade) : kept : $0.clips } ?? []
        case .clips: shownClips
        case .streamer(let slug): (clips.value ?? []).filter { $0.streamer == slug }
        case .looks: examples
        default: []
        }
    }

    /// A full video shows the looks of many clips, so it is no example of one. A drawn video has no camera to lay out: it comes last.
    private var examples: [ClipCard] {
        let ready = (clips.value ?? []).filter { $0.ready && $0.origin != "compilation" }
        return ready.filter { $0.origin != "studio" } + ready.filter { $0.origin == "studio" }
    }

    var shownClips: [ClipCard] {
        let asked = query.trimmingCharacters(in: .whitespaces)
        return (clips.value ?? []).filter { card in
            let fits = switch filter {
            case .all: true
            case .byHand: card.isByHand
            case .reason(let reason): card.main == reason || card.why.contains { $0.reason == reason }
            }
            return fits && (asked.isEmpty || card.title.localizedStandardContains(asked))
        }
    }

    func card(_ id: String?) -> ClipCard? {
        guard let id else { return nil }
        return order.first { $0.id == id } ?? today.value?.clips.first { $0.id == id } ?? clips.value?.first { $0.id == id }
    }

    var onStage: ClipCard? { card(chosen) }

    /// The picture on the stage was clicked. A video of the Studio is drawn with its captions first.
    func playOrPause() {
        if place == .studio, inner == nil { return studio.play() }
        HubMainBusy.measure("clips.stage.play")
        player.toggle()
    }

    /// The clip that the pictures of the page Looks are made of: the one on the stage when it has his head, else the first that has.
    var sample: ClipCard? {
        let rows = order
        if let now = onStage, now.cover != nil { return now }
        return rows.first { $0.cover != nil } ?? onStage ?? rows.first
    }

    /// Opens the clip on the stage with one more effect in it.
    /// The style of the page goes into this clip alone; one undo in the editor takes it back.
    func put(style: ClipsCaptions.Style, into clip: String) {
        HubMainBusy.measure("clips.clip.putStyle")
        Task {
            do {
                let span = HubPerf.begin("clips.clip.setCaptions", clip, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.SetCaptions.self, .init(clipId: clip, styleId: style.id))
                work.notice = .init(text: "\(style.title) is in the clip.", link: .clip(clip))
            } catch {
                work.notice = .init(ClipsService.failure(error, of: ClipsAPI.SetCaptions.name))
            }
        }
    }

    func put(effect: String, into clip: String) {
        // It goes in where the picture shows it. Somebody who played the clip stands at a second of his own.
        guard player.second > 0 || !looks.seen.isWaiting else { return }
        HubMainBusy.measure("clips.clip.putEffect")
        let second = player.second > 0 ? player.second : looks.seen.second ?? 0
        Task {
            do {
                let span = HubPerf.begin("clips.clip.addEffect", clip, awaits: true)
                defer { span.end() }
                try await backend.run("effect.add", ["clipId": .text(clip), "effect": .text(effect), "atSec": .number(second)])
                open(clip: clip)
            } catch {
                work.notice = .init(ClipsService.failure(error, of: "effect.add"))
            }
        }
    }

    /// The best cut-out of a streamer in the clips that were read.
    func cover(of slug: String) -> ClipCard.Cover? {
        (today.value?.clips ?? []).filter { $0.streamer == slug }.compactMap(\.cover).best ?? (clips.value ?? []).filter { $0.streamer == slug }.compactMap(\.cover).best
    }

    func stage(of card: ClipCard) -> ClipCard.Stage { decided[card.id] ?? card.stage }

    /// A clip that the search took off the wall leaves the stage too, or Keep would decide a clip that nobody sees. After a
    /// search that found nothing the first clip comes back with the wall.
    private func stageFollowsWall() {
        guard place == .clips, inner == nil else { return }
        guard let id = chosen else { return chooseFirst() }
        guard !shownClips.contains(where: { $0.id == id }) else { return }
        leaveClip()
        player.clear()
        chooseFirst()
    }

    /// The first one that waits for a decision, so that the page opens where the work goes on. Looks decides nothing: its first example.
    func chooseFirst() {
        if let now = card(chosen), now.isShown || now.id != waitsOnStage { return }
        let rows = order.filter(\.isShown), made = rows.first { place == .looks || $0.ready && stage(of: $0) == .new } ?? rows.first
        guard let first = made ?? order.first(where: { $0.making != nil }) ?? order.first else { return chosen = nil }
        waitsOnStage = made == nil ? first.id : nil
        // The window chose it and not the person, so it makes no sound.
        choose(first.id, plays: false)
    }

    /// The clip that the window itself put on the stage while none was finished. The first finished one takes its place.
    @ObservationIgnored private var waitsOnStage: String?

    /// A clip that a person chooses plays at once, when he wants it so.
    var playsChosen: Bool { ClipsPreferences.playOnSelect.value(work.defaults) }

    /// Nothing of the wall is in front: the recording itself takes the stage.
    func leaveClip() {
        following?.cancel()
        chosen = nil
        playing = nil
    }

    func choose(_ id: String, plays: Bool? = nil) {
        if plays == nil { HubMainBusy.measure("clips.stage.choose") }
        following?.cancel()
        guard chosen != id || playing != id else {
            // A second press on the clip of the stage plays it or stops it. A step back only brings a clip there.
            if plays == nil { player.toggle() }
            return
        }
        recording?.letGo()
        chosen = id
        show(id, plays: plays ?? playsChosen)
    }

    /// The clip of the stage has another movie than before.
    func showAgain(_ id: String) {
        guard chosen == id else { return }
        playing = nil
        choose(id, plays: false)
    }

    private func show(_ id: String, plays: Bool) {
        guard let card = card(id) else { return }
        playing = id
        onScreen = (card.plays, card.previewIsNow)
        if place != .studio, place != .looks || inner != nil { drawing.look(at: card, isHeld: activity.paused) }
        guard let preview = card.plays else { return player.clear() }
        player.load(URL(fileURLWithPath: preview), page: nil)
        if plays { player.play() }
    }

    /// The movie that the stage has, and whether it was the newest one then.
    @ObservationIgnored private var onScreen: (path: String?, isNow: Bool?) = (nil, nil)

    /// The clip on the stage got a newer movie. It comes in by itself, but never into a clip that somebody hears at the moment.
    func followMovie() {
        guard let id = chosen, playing == id, let card = card(id), !player.isPlaying, onScreen.path != card.plays || onScreen.isNow == false && card.previewIsNow == true else { return }
        showAgain(id)
    }

    /// How many cards stand in one row, so that ↑ and ↓ go straight up and down. The page says it when its width changes.
    @ObservationIgnored var rowLength = 5

    /// Nobody is watched and nothing was cut: the window asks its one question, also when the first answer led to nothing.
    var isFirstStart: Bool { streamers.isEmpty && (counts?.clips ?? 0) == 0 && work.prepareRuns.allSatisfy { $0.state == .failed } && today.value?.posts.isEmpty != false }

    /// Kept, and stopped before they were made. They cannot be posted, so the shelf only counts them.
    var keptUnmade: Int { (clips.value ?? today.value?.clips ?? []).count { !$0.isShown && stage(of: $0) == .kept } }

    /// Clips that a person kept and that stand in no post.
    var kept: [ClipCard] { (clips.value ?? today.value?.clips ?? []).filter { $0.ready && stage(of: $0) == .kept } }

    /// A post of the week: its clip comes onto the stage, and the keys under it are the ones of the post.
    func choose(post: ClipsPlan.Card, plays: Bool? = nil) {
        if plays == nil { HubMainBusy.measure("clips.stage.choosePost") }
        posting.chosen = post.id
        posting.picked = nil
        guard chosen != post.clipId || playing != post.clipId else { return }
        chosen = post.clipId
        show(post.clipId, plays: plays ?? playsChosen)
    }

    /// A kept clip of the week. An empty week shows them large and has no stage; else the marked one is on it.
    func pick(_ clip: ClipCard, plays: Bool? = nil) {
        if plays == nil { HubMainBusy.measure("clips.stage.pick") }
        posting.picked = clip.id
        guard !invitesPosts, chosen != clip.id || playing != clip.id else { return }
        chosen = clip.id
        show(clip.id, plays: plays ?? playsChosen)
    }

    /// Every new clip of Today has its answer.
    var isDecided: Bool { today.value.map { today in !today.clips.contains { $0.ready && stage(of: $0) == .new } } ?? false }

    /// The card that a measurement holds the pointer on. A person's pointer is known to the card alone.
    var pointed: String? { didSet { light() } }

    /// Whether one card is chosen and pointed at, as a value of its own: a card that read `chosen` was drawn again at every
    /// choice, so one click drew every card of the wall.
    @Observable
    @MainActor
    final class CardMark {
        fileprivate(set) var isChosen = false
        fileprivate(set) var isPointed = false
    }

    @ObservationIgnored private var marks: [String: CardMark] = [:]
    /// The two cards that are lit. The mark of a new card is made from these, so that making it reads nothing that changes.
    @ObservationIgnored private var lit: (chosen: String?, pointed: String?) = (nil, nil)

    func mark(_ id: String) -> CardMark {
        if let mark = marks[id] { return mark }
        let mark = CardMark()
        (mark.isChosen, mark.isPointed) = (lit.chosen == id, lit.pointed == id)
        marks[id] = mark
        return mark
    }

    private func light() {
        let next = (chosen: chosen, pointed: pointed)
        if next.chosen != lit.chosen {
            lit.chosen.flatMap { marks[$0] }?.isChosen = false
            next.chosen.flatMap { marks[$0] }?.isChosen = true
        }
        if next.pointed != lit.pointed {
            lit.pointed.flatMap { marks[$0] }?.isPointed = false
            next.pointed.flatMap { marks[$0] }?.isPointed = true
        }
        lit = next
    }

    /// Grows with each step of the keys, for a page that scrolls after them.
    var walked = 0

    func step(_ by: Int, around: Bool = false) {
        walked += 1
        if recording != nil { return walk(by) }
        if place == .posting {
            _ = walksWeek(by < 0 ? 123 : 124, by, 0)
            return
        }
        let rows = order.filter(\.isShown)
        guard !rows.isEmpty else { return }
        let now = rows.firstIndex { $0.id == chosen }
        choose(rows[now.map { around ? ($0 + by + rows.count) % rows.count : min(rows.count - 1, max(0, $0 + by)) } ?? 0].id)
    }
}
