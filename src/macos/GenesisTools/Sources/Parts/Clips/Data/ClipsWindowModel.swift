import AppKit
import Observation

enum ClipsLoad<Value> {
    case idle
    case loading
    case loaded(Value)
    case failed(ClipsFailure)

    var value: Value? { if case .loaded(let value) = self { value } else { nil } }
    var failure: ClipsFailure? { if case .failed(let failure) = self { failure } else { nil } }
}

/// Without this an @Observable model tells every reader of a value that an answer of the service assigned it again, although
/// nothing differs. It compares first, so only a change draws.
extension ClipsLoad: Equatable where Value: Equatable {}

/// The open clip and what a person does with it. The service owns the data; this holds the clip, the selection and the steps
/// ⌘Z takes back. The views read it; only this class changes what the service said (this file and its extensions: +Lists,
/// +Decisions, +Edit, +Pieces, +Layout, +Captions, +Work, +Prepare and the webcam question). A recording has a model of its
/// own (RecordingModel).
@MainActor
@Observable
final class ClipsWindowModel {
    struct Notice: Equatable, Identifiable {
        enum Link: Equatable { case undo, clip(String), reveal(String), look(String), goOn, writeOver }
        let id = UUID()
        let text: String
        var isError = false
        var link: Link?
        /// It waits until a person has seen it: the end of a job that he may have left alone.
        var stays = false
        /// The kind of the job that failed.
        var kind: String?
        /// What the program said, behind "Show details".
        var detail: String?

        init(text: String, isError: Bool = false, link: Link? = nil, stays: Bool = false, kind: String? = nil, detail: String? = nil) {
            (self.text, self.isError, self.link, self.stays, self.kind, self.detail) = (text, isError, link, stays, kind, detail)
        }

        /// An error stays until a click, and so does a question with its key: after six seconds nobody could answer it.
        var leavesByItself: Bool { !isError && !(stays && link != nil) }

        init(_ failure: ClipsFailure, kind: String? = nil) {
            self.init(text: failure.sentence, isError: true, kind: kind, detail: failure.detail.isEmpty ? nil : failure.detail)
        }
    }

    /// A step ⌘Z takes back.
    enum Step: Equatable {
        /// One change of a clip's edit, which the service takes back and does again.
        case edit(clip: String, name: String)
        case dropped(clip: String, id: String, title: String)
    }

    /// The service's question before it transcribes: only a person says yes.
    struct WordsQuestion: Equatable { let clip: String; let seconds: Double; let reason: String }

    let backend: ShapedBackend
    let player: ClipsPlayer
    let timeline = TimelineState()
    let media = TimelineMedia()
    let preview: ClipPreview
    let edit: ClipEdit
    let layout: LayoutEdit
    let gallery: StyleGallery
    let mixes: HideMixes
    let effects: EffectsModel
    let defaults: UserDefaults

    var overview: ClipsLoad<ClipsOverview> = .idle
    /// The clip that is open.
    private(set) var clipID: String?
    /// The shape in which it is worked on, when that is not its own one: the clip was opened from a full video.
    private(set) var shape: ClipShape?
    /// In which shape each clip was open last. ⌘Z goes over one shape at a time.
    @ObservationIgnored private var shapeOfSteps: [String: String] = [:]
    /// The tool whose page is open; nil shows the list of all tools. "The clip" is the page of a clip with nothing chosen.
    var tool: EditorToolID? = .clip { didSet { if tool != oldValue { toolChanged() } } }
    /// The tool changes only to show the question over the source.
    @ObservationIgnored var isAskingOnStream = false
    /// Every element of the edit, whoever made it.
    var items: [ClipsItem] = []
    /// The chosen thing when it is no effect: an element, a frame on the stream, a scene.
    var element: ItemRef? { didSet { if element != oldValue { lastWord = nil } } }
    /// The looks that make a text a note.
    var noteLooks: Set<String> = []
    /// The page of the texts shows the hook, also while the clip has none.
    var wantsHook = false
    /// The last word of a choice of several.
    var lastWord: Int?
    /// The scenes as they were when a person said that new clips start like them.
    var keptScenes: [ClipsScene]?
    /// How far the arrow keys moved a text that is not saved yet.
    @ObservationIgnored var nudged: (id: String, x: Double, y: Double)?
    /// The last click on the picture: a second one at the same place takes the thing below.
    @ObservationIgnored var clicks = HandleStack<ItemRef>()
    /// The texts over a thing that such a click took. Their hands let the pointer through to it.
    var passed: (over: Set<String>, to: String)?
    @ObservationIgnored lazy var clock = PlayedClock(self)
    /// The field of the chosen word takes the keys.
    var typesWord = false
    /// The step of "Who may watch it" under a hand that has not let go yet.
    var audienceTried: String?
    @ObservationIgnored lazy var noteLibrary = library(.note)
    @ObservationIgnored lazy var captionShelf = CaptionsShelf(model: self)
    @ObservationIgnored lazy var textShelf = ClipsShelf(model: self, library: library(.text))
    @ObservationIgnored lazy var noteShelf = ClipsShelf(model: self, library: noteLibrary)
    /// The shared tools stand in it as soon as the edit is open.
    var toolTable = ToolTable([])
    /// The edit of the open clip on the desk of the recording editor: its picture is drawn live, and the shared tools change it.
    /// Nil in a build without that part, and then the service draws the pictures.
    var desk: (any EditorDesk)?
    @ObservationIgnored var isDeskComing = false
    /// Asks for a file. A test puts its own answer in.
    @ObservationIgnored var chooseFile: ([String], String, @escaping (String) -> Void) -> Void = ClipsFilePanel.choose
    var clip: ClipsLoad<ClipsDetail> = .idle { didSet { followCuts() } }
    /// What is said in a clip, line by line.
    @ObservationIgnored var said: (clip: String, lines: [ClipsSaidLine])?
    var selectedProposal: String? {
        didSet {
            if selectedProposal != nil { (selectedAbsent, element) = (nil, nil) }
            if selectedProposal != oldValue { chooseStage() }
        }
    }
    /// An effect that is not in this clip, while a person reads why.
    var selectedAbsent: String?
    /// The window around the clip editor, which keeps the cards and the decisions.
    @ObservationIgnored var around: Around?
    /// The version a person looks at, for a proposal that has several; by its id.
    var chosenVariants: [String: String] = [:]
    /// What a person typed as the title of a clip, by its id. The service saves it a moment later.
    var titleDrafts: [String: String] = [:]
    @ObservationIgnored var unsavedTitles: Set<String> = []
    @ObservationIgnored var titleSave: Task<Void, Never>?
    /// The window on the source picture that a person says yes or no to.
    var webcam: WebcamQuestion?
    /// The next click on the source picture names a thing to follow.
    var isPointing = false
    /// A person put the question of this clip off; it comes back when the clip is opened again.
    @ObservationIgnored var webcamIsPostponed = false
    var jobs: [ClipsJob] = []
    /// A way out of a dangerous word that was pressed before its clip was read.
    @ObservationIgnored var waitingWay: (clip: String, way: DangerWay, second: Double)?
    var notice: Notice?
    var wordsQuestion: WordsQuestion?
    var check: ClipsLoad<ClipsCheck> = .idle
    var checkChannel: String?
    var isConnected = false
    var connectionFailure: ClipsFailure?
    var steps: [Step] = []
    /// What ⇧⌘Z does again. A new change empties it.
    var undone: [Step] = []
    /// The changes of the edit wait for each other.
    @ObservationIgnored var changing: Task<Void, Never>?
    @ObservationIgnored var nudging: Task<Void, Never>?
    @ObservationIgnored private var rereading: Task<Void, Never>?
    var asksForAddress = false { didSet { if asksForAddress { HubMainBusy.measure("clips.sheet.address"); finding = nil } } }
    var finding: Finding?
    var asksToPrepare = false { didSet { if asksToPrepare { HubMainBusy.measure("clips.sheet.prepare") } } }
    var asksForPair = false { didSet { if asksForPair { HubMainBusy.measure("clips.sheet.pair") } } }
    /// The ideas that were there before two clips were paired, and what the other clip is.
    /// The clip that a person let look at again, and the ideas that it had then.
    @ObservationIgnored var lookedAgain: (clip: String, ideas: Set<String>)?
    @ObservationIgnored var beforePair: Set<String> = []
    @ObservationIgnored var pairedAs = ClipsAPI.Pair.Kind.moment
    var prepareRuns: [ClipsPrepareRun] = []
    /// Jobs whose end was heard already. A short job ends before the call that started it answers, and that answer still
    /// calls it queued: without this it stayed in the list for ever.
    @ObservationIgnored private var ended: Set<String> = []
    /// Clips whose scan a person asked for: their proposals follow by themselves.
    @ObservationIgnored var proposeAfterScan: Set<String> = []
    /// What a person asked for before anybody had looked at the clip. It happens when the scan is done.
    @ObservationIgnored var afterScan: [String: AfterScan] = [:]
    /// How many effects were switched when a clip was last proposed for: after more switches its list is out of date.
    @ObservationIgnored var proposedAfter: [String: Int] = [:]
    /// The clip went to the editor, so its edit can differ when the reader comes back.
    @ObservationIgnored var wentToEditor = false
    /// Other pages that wait for the window to have the keyboard again.
    @ObservationIgnored var onReturn: () -> Void = {}
    /// Starts the recorder's editor on a movie. A test puts its own in.
    @ObservationIgnored var openEditor: (String, @escaping @MainActor (Error) -> Void) -> Void = { RecorderLaunch.edit($0, failed: $1) }
    /// Return on the page of the hook goes into its field.
    var typesHook = false
    @ObservationIgnored var chancesWork: Task<Void, Never>?
    @ObservationIgnored var itemsWork: Task<Void, Never>?
    /// The change that waits for a yes, because it writes over what a person did by hand.
    @ObservationIgnored var writeOver: (() -> Void)?
    /// False while the service is older than this window and knows no elements.
    @ObservationIgnored var reachesItems = true
    /// What the other clips have of the kind of an element, by "clip/element". Read when the panel of its look opens.
    var lookTakers: [String: [String: Int]] = [:]
    /// The newest open wins: an answer for a clip that the reader left is dropped.
    @ObservationIgnored private var opened = 0
    /// The pages of the window around it: a recording at a second of it, the text to post, the keys, and an effect with when
    /// it comes.
    @ObservationIgnored var goToRecording: ((String, Double?) -> Void)?
    @ObservationIgnored var goToPost: ((String) -> Void)?
    @ObservationIgnored var goToKeys: (() -> Void)?
    @ObservationIgnored var goToEffect: ((String) -> Void)?
    /// A person stopped all work, so nothing that waits here begins by itself.
    var isHeld = false
    /// Lets all work go on again.
    @ObservationIgnored var goOn: () -> Void = {}
    /// A page that waits for a job of its own says its end itself, so nothing is said twice.
    @ObservationIgnored var isHeardByPage: (ClipsJob) -> Bool = { _ in false }

    init(backend service: ClipsBackend, player: ClipsPlayer, defaults: UserDefaults = .standard) {
        let backend = ShapedBackend(service)
        self.backend = backend
        self.player = player
        self.defaults = defaults
        preview = ClipPreview(backend: backend, player: player, defaults: defaults)
        edit = ClipEdit(backend: backend)
        layout = LayoutEdit(backend: backend)
        gallery = StyleGallery(backend: backend)
        mixes = HideMixes(backend: backend)
        effects = EffectsModel(backend: backend)
        effects.tell = { [weak self] in self?.notice = $0 }
        backend.onSignal = { [weak self] in self?.hear($0) }
        player.onPicture = { [weak self] in self?.edit.movieIsThere() }
        preview.changed = { [weak self] in self?.chooseStage() }
        toolTable = ClipTools.table(self, shared: [])
    }

    func start() {
        overview = .loading
        backend.start()
    }

    // MARK: What the service says

    private func hear(_ signal: ClipsSignal) {
        switch signal {
        case .connected:
            // Another service counts its jobs from one again.
            ended = []
            isConnected = true
            connectionFailure = nil
            Task { await reload() }
        case .lost:
            isConnected = false
            if overview.value == nil {
                overview = .failed(ClipsFailure(sentence: "Clips does not answer.",
                                                detail: "The window tries again by itself. By hand: tools clips serve"))
            }
        case .job(let job): heard(job)
        case .prepare(let run): heard(run)
        case .changed(let change):
            // A change of this window brings the clip with its own answer, so its echo asks nothing again.
            if change.what == "clip", edit.isBusy { return readOverviewLater() }
            Task {
                await loadOverview()
                if change.what == "clip", let id = clipID, change.id == id { await readChange(of: id) }
                if change.what == "effects" {
                    await effects.reload()
                    gallery.read(clip.value?.clip.id, then: { [weak self] in self?.showStyles() })
                    readNoteLooks()
                }
            }
        }
    }

    /// The lists are read again when the hands rest: a clip in work changes many times a minute.
    private func readOverviewLater() {
        rereading?.cancel()
        rereading = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled { await self?.loadOverview() }
        }
    }

    func reload() async {
        let span = HubPerf.begin("clips.window.reload", awaits: true)
        defer { span.end() }
        await loadOverview()
        await readPrepareRuns()
        readNoteLooks()
        await effects.load(streamer: effects.streamer ?? overview.value?.streamers.first { $0.clips > 0 }?.slug)
        if let known = try? await backend.call(ClipsAPI.Jobs.self, .init()).jobs { jobs = known.filter { $0.isOpen && ![ClipPreview.jobKind, ClipsAPI.LoadAhead.jobKind].contains($0.kind) } }
    }

    func loadOverview() async {
        do {
            overview = .loaded(try await backend.call(ClipsAPI.Overview.self, .init()))
        } catch {
            // The lists stay while a later read fails; only a first read has nothing to show.
            if overview.value == nil { overview = .failed(ClipsService.failure(error, of: "overview")) }
        }
    }

    func heard(_ job: ClipsJob) {
        if !job.isOpen { ClipsPictures.shared.lookAgain() }
        // The picture itself shows how its preview goes.
        if job.kind == ClipPreview.jobKind { return preview.heard(job) }
        // Nobody waits for it, but how far the ends of the clip can go is known from now on.
        if job.kind == ClipsAPI.LoadAhead.jobKind {
            if job.state == .done, let id = job.target.clipId, clipID == id, edit.draft == nil { Task { await refreshClip(id) } }
            return
        }
        if isFinding(job) || gallery.hears(job) || mixes.hears(job) { return }
        if job.isOpen ? ended.contains(job.id) : !ended.insert(job.id).inserted { return }
        if let index = jobs.firstIndex(where: { $0.id == job.id }) {
            jobs[index] = job
        } else if job.isOpen {
            jobs.append(job)
        }
        let isOfPage = isHeardByPage(job)
        guard !job.isOpen else { return }
        jobs.removeAll { $0.id == job.id }
        if isOfPage { return }
        switch job.state {
        case .failed:
            let told = PlainWords.failed(job)
            notice = Notice(text: told.sentence, isError: true, kind: job.kind, detail: told.detail)
            if job.kind == "clip.scan", let id = job.target.clipId { goOnWithoutChange(id) }
        case .cancelled: notice = Notice(text: "\(job.label) was cancelled.")
        case .done: finished(job)
        case .queued, .running: break
        }
    }

    private func finished(_ job: ClipsJob) {
        // What failed before works now.
        if notice?.isError == true, notice?.kind == job.kind { notice = nil }
        switch job.kind {
        case "recording.open":
            // A look that the page of the recording started itself has no address sheet, and that page hears the job.
            guard let id = job.result?.vodId else { return }
            if finding != nil || asksForAddress { goToRecording?(id, nil) }
        case "clip.cut":
            if let id = job.result?.clipId { notice = Notice(text: "The clip is cut.", link: .clip(id), stays: true) }
        case "clip.scan":
            guard let id = job.target.clipId else { return }
            goOn(id)
            guard proposeAfterScan.remove(id) != nil else { return }
            Task { await startJob(ClipsAPI.Propose.self, .init(clipId: id)) }
        case "clip.propose":
            if let id = job.target.clipId, lookedAgain?.clip == id { Task { await tellLookedAgain(id) } }
        case "clip.pair":
            if let id = job.target.clipId { Task { await tellPaired(id) } }
        case "clip.titles":
            // A hook becomes an effect that can be accepted once the director has read it.
            guard let id = job.target.clipId else { return }
            Task { await startJob(ClipsAPI.Propose.self, .init(clipId: id)) }
        case "post.start", "post.due":
            Task { await tellPosted(job) }
        case "clip.export":
            let title = overview.value?.clips.first { $0.id == job.target.clipId }?.title
            if let path = job.result?.path { notice = Notice(text: ["\(title.map { "“\($0)”" } ?? "The clip") is exported.", job.result?.loudness?.say, job.result?.lost].compactMap { $0 }.joined(separator: " "), link: .reveal(path), stays: true) }
        default: break
        }
    }

    // MARK: Opening

    /// `shape`: the shape of the video that it is opened from. Else the clip as it is by itself.
    func open(clip id: String, in shape: ClipShape? = nil) {
        HubMainBusy.measure("clips.clip.open")
        opened += 1
        let turn = opened
        Task { await saveTitles() }
        closeDesk()
        leaveWebcam()
        webcamIsPostponed = false
        isPointing = false
        clipID = id
        self.shape = shape
        if shapeOfSteps[id] ?? "" != shape?.format ?? "" {
            // The steps of another shape are not on this picture. The service knows the ones that are.
            steps.removeAll { $0.clip == id }
            undone.removeAll { $0.clip == id }
            shapeOfSteps[id] = shape?.format
        }
        notice = nil
        check = .idle
        wordsQuestion = nil
        if waitingWay?.clip != id { waitingWay = nil }
        preview.close()
        edit.close()
        layout.close()
        gallery.leaveClip()
        mixes.leave()
        clip = .loading
        items = []
        element = nil
        selectedProposal = nil
        selectedAbsent = nil
        audienceTried = nil
        tool = .clip
        player.waiting()
        Task { await openClip(id, turn: turn) }
    }

    /// The window went back to a place of its own: what is still loading for this one is dropped.
    func leave() {
        opened += 1
        waitingWay = nil
        Task { await saveTitles() }
        closeDesk()
        leaveWebcam()
        isPointing = false
        preview.close()
        edit.close()
        layout.close()
        gallery.leaveClip()
        mixes.leave()
        clipID = nil
        shape = nil
        clip = .idle
        player.clear()
        let turn = opened
        Task {
            // A change that is still on its way belongs to the shape in which it was made.
            await changing?.value
            if isStill(turn) { backend.put(nil, in: nil) }
        }
    }

    private func openClip(_ id: String, turn: Int) async {
        let span = HubPerf.begin("clips.clip.load", id, awaits: true)
        defer { span.end() }
        do {
            await changing?.value
            guard turn == opened else { return }
            backend.put(id, in: shape)
            // The service lays the clip out for this shape first, as the video shows it now.
            if let shape { _ = try await backend.call(ClipsAPI.CompilationFace.self, .init(id: shape.video, entry: shape.entry)) }
            let detail = try await backend.call(ClipsAPI.GetClip.self, .init(clipId: id))
            guard turn == opened else { return }
            clip = .loaded(filled(detail))
            if let waiting = waitingWay, waiting.clip == detail.clip.id {
                waitingWay = nil
                takeWayOut(waiting.way, at: waiting.second)
            }
            // The ids of proposals are the same in every clip, so a choice never goes along to the next one.
            chosenVariants = [:]
            restoreHook(detail)
            if detail.effects == nil { readChances() }
            media.load(detail.clip.movie, seconds: detail.clip.durationSec)
            timeline.show(duration: detail.clip.durationSec, gaps: detail.trim?.gaps ?? [], played: playedRange)
            edit.open(id)
            readItems()
            openStream()
            openDesk(detail, turn: turn)
            Task { await readWords(id) }
            gallery.read(id, then: { [weak self] in self?.showStyles() })
            preview.open(clip: id, movie: detail.clip.movie, page: detail.clip.source.url.flatMap(URL.init), shows: shape == nil ? overview.value?.drafts?.first { $0.id == id }?.preview : nil)
            askForWebcam(detail)
            askPreview()
            // Some seconds more of the recording, so that a longer clip is there at once. The service does it when it rests.
            if detail.trim != nil { Task { _ = try? await backend.call(ClipsAPI.LoadAhead.self, .init(clipId: id)) } }
            if !detail.transcript { await askForWords(id) }
            guard turn == opened, shape == nil, detail.facts.scanned, effects.switches > proposedAfter[id] ?? 0 else { return }
            proposedAfter[id] = effects.switches
            await startJob(ClipsAPI.Propose.self, .init(clipId: id))
        } catch {
            guard turn == opened else { return }
            let failure = ClipsService.failure(error, of: "clip.get")
            clip = .failed(failure)
            player.fail(failure.sentence, page: nil)
        }
    }

    /// Whether the clip that was opened then is still the open one.
    func isStill(_ turn: Int) -> Bool { turn == opened }

    func refreshClip(_ id: String) async {
        let turn = opened
        // Another shape takes over what is new in the clip before it is shown, and then the desk has to read it, too.
        let read = shape == nil ? try? await backend.call(ClipsAPI.GetClip.self, .init(clipId: id)) : try? await backend.call(ClipsAPI.Settle.self, .init(clipId: id)).detail
        guard let detail = read, turn == opened else { return }
        took(detail)
        await readWords(id)
        if shape != nil, !edit.isBusy { deskReads() }
    }

    /// An agent or a command changed the edit of the clip on screen: its picture is drawn again, and Undo takes that change
    /// back first. The echo of a change of this window has the revision that is here already.
    private func readChange(of id: String) async {
        let before = clip.value?.revision
        await refreshClip(id)
        guard clipID == id, !edit.isBusy, let now = clip.value?.revision, now != before else { return }
        forgetSteps(of: id)
        edit.began()
        edit.ended(nil)
    }

    /// The styles came after the clip: its captions show as one of them from now on.
    private func showStyles() {
        if let detail = clip.value { clip = .loaded(filled(detail)) }
    }

    /// The clip as the service has it now.
    func took(_ detail: ClipsDetail) {
        guard clipID == detail.clip.id else { return }
        media.load(detail.clip.movie, seconds: detail.clip.durationSec)
        if clip.value?.clip.durationSec != detail.clip.durationSec { timeline.show(duration: detail.clip.durationSec, gaps: detail.trim?.gaps ?? []) }
        clip = .loaded(filled(detail))
        if detail.effects == nil { readChances(after: .milliseconds(700)) }
        if detail.transcript { wordsQuestion = nil }
        // An undo and the page of the whole clip change the look, too, and the styles come with another answer. With that page
        // closed the choice of before still counts: "Start like this one" keeps it for the next clips.
        if gallery.isOpen || gallery.answer?.chosen != nil, let look = clip.value?.look?.captions.value, look != "off", look != gallery.chosen?.id { gallery.read(detail.clip.id) }
        askForWebcam(detail)
        openStream()
        readItems()
        if selectedProposal != nil, proposal == nil { selectedProposal = nil }
        // While a person still changes things a render of every step would only heat the Mac: the still shows them.
        chooseStage()
        askPreview(after: edit.isAhead ? .milliseconds(1200) : .milliseconds(200))
    }

    func retry() {
        if let clipID { open(clip: clipID, in: shape) } else { start() }
    }

    /// The address in the sheet: asked for, or refused with its reason. The sheet closes when the recording is found.
    struct Finding: Equatable { var job: String?; var failure: String? }

    func find(address: String) {
        HubMainBusy.measure("clips.recording.find")
        finding = Finding()
        Task {
            do {
                let job = try await backend.call(ClipsAPI.OpenRecording.self, .init(url: address)).job
                if finding?.failure == nil { finding?.job = job.id }
                heard(job)
            } catch {
                finding = Finding(failure: ClipsService.failure(error, of: "recording.open").sentence)
            }
        }
    }

    func stopFinding() {
        asksForAddress = false
        let job = finding?.job
        finding = nil
        if let job { Task { _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) } }
    }

    /// Whether the sheet takes this news. A job can fail before the call that started it was answered.
    private func isFinding(_ job: ClipsJob) -> Bool {
        guard let asked = finding, job.kind == "recording.open", asked.job == nil || asked.job == job.id else { return false }
        if job.state == .failed {
            finding = Finding(failure: job.message ?? "The recording could not be read.")
            jobs.removeAll { $0.id == job.id }
            ended.insert(job.id)
            return true
        }
        guard asked.failure == nil else { return true }
        // Something of it is read, so the address was right. The status line goes on from here.
        if job.progress != nil || !job.isOpen {
            finding = nil
            asksForAddress = false
        }
        return false
    }
}
