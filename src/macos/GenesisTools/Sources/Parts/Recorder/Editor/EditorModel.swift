import AVFoundation
import AppKit
import Observation
import SwiftUI

@MainActor
@Observable
final class EditorModel {
    /// Set only by the edit path (EditorEdits.swift): what the recorder service answered, or the CLI saved.
    var project: EditProject {
        didSet {
            if project.layers != oldValue.layers || project.camera != oldValue.camera || project.clips != oldValue.clips {
                updateLayerRows()
            }
            if project.audio != oldValue.audio || project.source.video != oldValue.source.video {
                if project.source.video != oldValue.source.video { sourceAudioFacts = nil }
                updateSoundRows()
            }
        }
    }
    private(set) var layerRows: [EditorLayerRow] = []
    private(set) var layerRowIDs: [String] = []
    private(set) var rowClips: [TimelineMap.Placed] = []
    private(set) var layersByID: [String: EditorLayerRow] = [:]
    /// The pictures and movies over the recording whose file is gone.
    private(set) var lostLayers: Set<String> = []
    /// The layers whose file was there at the last look.
    @ObservationIgnored private var foundLayers: Set<String> = []
    @ObservationIgnored private var layerFiles: [String: String] = [:]
    @ObservationIgnored private var layerFilesLook: Task<Void, Never>?
    private(set) var soundRows: [EditorSoundRow] = []
    @ObservationIgnored private var overviewRows: [EditorSoundRow] = []
    private(set) var overviewPeaks: [Float] = []
    private(set) var overviewMuted = false
    @ObservationIgnored var focusedEditorRow: EditorRowFocus?
    var requestedRowFocus: EditorRowFocus?
    @ObservationIgnored private var fileWaveforms: [URL: Waveform] = [:]
    var sourceAudioFacts: EditProject.AudioFacts?
    let store: ProjectStore
    /// The edit session on the recorder service (EditorSession.swift); offline, edits run in `tools`.
    @ObservationIgnored let session: EditorSession
    /// The continuous change in progress (a slider, a drag), one undo step once it rests.
    @ObservationIgnored var gesture: EditGesture?
    @ObservationIgnored var savingGestures = 0
    @ObservationIgnored var gestureSaveFailed = false
    @ObservationIgnored var gestureWaiters: [(Bool) -> Void] = []
    @ObservationIgnored var exportWaiting = false
    /// What other writers did to the edit during a drag, in order: each change's action ("undo", "redo", or nil for
    /// an edit). Their history moves are played when the drag ends, before its own step, and the edit is fetched then.
    @ObservationIgnored var outsideDuringGesture: [String?] = []
    let clock = PlayheadClock()
    let filmstrip = Filmstrip(span: "recorder.filmstrip")
    let waveform = Waveform(span: "recorder.waveform")
    @ObservationIgnored let player = AVPlayer()
    @ObservationIgnored let zoom: ZoomState
    @ObservationIgnored var asset: AVURLAsset
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var playerWatch: NSKeyValueObservation?
    @ObservationIgnored var renderTask: Task<Void, Never>?
    @ObservationIgnored var renderID: UUID?
    @ObservationIgnored var rebuildSoon: DispatchWorkItem?
    /// What ⌘Z and ⇧⌘Z would take back or make again, for their names in the Edit menu: the service keeps the
    /// edit's real undo stack, and each step here mirrors one change this window made or took from outside.
    @ObservationIgnored var undoStack: [UndoStep] = []
    @ObservationIgnored var redoStack: [UndoStep] = []
    /// Undo steps the service kept from before this window opened (an edit's steps outlive a close): ⌘Z takes them
    /// once the window's own steps are used up, so an undo survives a reopen.
    @ObservationIgnored var earlierSteps = 0
    /// Counts the new steps (a change, an outside edit, a display switch); an undo or redo that fails puts its step
    /// back on the redo list only when no new step came since (a new step empties that list).
    @ObservationIgnored var historyGeneration = 0
    /// Starts a `tools` command for the window with its deadline in seconds and answers on the main thread
    /// (`ToolsRunner.run`); a test answers for the CLI instead.
    @ObservationIgnored var runTools: (_ argv: [String], _ timeout: TimeInterval,
                                       _ done: @escaping @MainActor (Int32, String, String) -> Void) -> Void = {
        ToolsRunner.run($0, timeout: $1, done: $2)
    }
    @ObservationIgnored let cursor: CursorTrack?
    /// The review comments beside the recording (comments.jsonl), watched so an agent's comment shows at once.
    @ObservationIgnored let commentsStore: ReviewCommentsStore
    /// The transcript cache beside the movie, watched so a transcription made outside the window (the REPL's
    /// `movie.transcript({ refresh: true })`, `tools transcribe -o`) or a deleted file reaches the captions.
    @ObservationIgnored let transcriptWatch: FileWatch
    /// The recording's manifest: recording.json is the title's truth, and only a file watch sees every rename route
    /// (the library, the REPL, and the CLI, which writes the file with no service involved).
    @ObservationIgnored let titleWatch: FileWatch
    /// Runs with the new title after a rename rewrote recording.json; the editor window shows it.
    @ObservationIgnored var onTitleChange: ((String) -> Void)?
    @ObservationIgnored private var shownTitle = ""
    @ObservationIgnored var transcriptReload: DispatchWorkItem?
    private(set) var reviewComments: [ReviewComment] = []
    /// The comment whose popover is open over the marks lane.
    var openComment: String?
    /// Which display a frames recording's proxy movie shows when (proxy.json); nil for any other movie.
    var displayPlan: DisplayPlan?
    /// `tools recorder proxy` makes the movie again for a display switch.
    var isSwitchingDisplay = false

    /// What a hand chooses in the picture or on the timeline opens its tool. The classic look opens a tab only where a click asks for it.
    var selection: EditorSelection = .none {
        didSet {
            guard selection != oldValue else { return }
            // A selection that opens another tool is one act: the tool's line measures it.
            if isCutout, let owner = tool(of: selection) {
                let opens = owner != tool
                tool = owner
                if opens { return }
            }
            HubMainBusy.measure("recorder.selection.choose")
        }
    }
    /// The banners of the last edits written from outside the window (EditorChangeFeed.swift).
    var changes: [EditChange] = []
    @ObservationIgnored var renderWarnings: Set<RenderWarnings.Entry> = []
    @ObservationIgnored var renderedPreview: EditRenderer.Rendered?
    /// Each banner's removal, cancelled while the pointer rests on it (`holdBanner`).
    @ObservationIgnored var bannerTimers: [UUID: Task<Void, Never>] = [:]
    /// A counter per zoom, hidden part, text or shape id: its timeline segment flashes each time it rises.
    var flashes: [String: Int] = [:]
    /// Rises when an outside edit changed the whole picture, so the preview flashes.
    var previewFlash = 0
    /// The open tool; nil shows the list of all tools.
    var tool: EditorToolID? {
        didSet { if tool != oldValue { HubMainBusy.measure("recorder.tool.choose") } }
    }
    /// The tab of the classic look, which shows the open tool.
    var tab: ClassicTab {
        get { ClassicTab.of(tool) }
        set { tool = newValue.tools[0] }
    }
    var isPlaying = false
    var canUndo = false
    var canRedo = false
    /// True while a continuous change is open (not one undo step yet).
    var edited = false
    var exportProgress: Double?
    /// The reads of the recording's screen text that run now (EditorModel+ScreenRead.swift).
    var screenReads: [ScreenRead.Use: ScreenRead] = [:]
    var notice: String?
    var noticeTone = NoticePill.Tone.success
    var noticeIsError: Bool { noticeTone == .error }
    /// Why the preview has no picture (the movie cannot be read, the edit keeps nothing); the preview shows it in place
    /// of the picture with Try again. Nil while the preview plays.
    var previewProblem: PreviewProblem?
    /// A `tools recorder apply` step runs (Remove Still Parts); its button shows progress and does not start another.
    var isRemovingIdle = false
    /// `tools recorder apply` measures the loudness (Normalize).
    var isNormalizing = false
    /// `tools transcribe` runs for the captions.
    var isTranscribing = false
    /// The movie has a cached transcript, so captions can be drawn.
    var hasTranscript = false
    /// Each transcript line's words as `tools recorder words` splits them, for the Captions tab's word pick; nil until
    /// read (EditorTranscriptCuts.swift).
    var lineWords: [TranscriptLineWords]?
    /// Why the last read of the words failed; nil after a read that worked.
    var lineWordsFailure: String?
    /// The watch that stops a play of a part (EditorModel+WordCuts.swift).
    @ObservationIgnored var playWatch: Task<Void, Never>?
    /// The words that are chosen in the text of the Words tool.
    var pickedWords: ClosedRange<WordPlace>?
    /// Words that were chosen while the text is read, or read again: chosen as soon as it is there.
    @ObservationIgnored var awaitedWords: ClosedRange<Double>?
    /// How the window around writes the words of each line (EditorDesk.heard).
    @ObservationIgnored var heard: [Int: [String]] = [:] { didSet { if heard != oldValue { lineWords = lineWords?.map { $0.written(as: heard) } } } }
    /// Writes a correction of the words where it has to go further than this edit (EditorDesk.onWords).
    @ObservationIgnored var writesWords: ((WordsFix) -> Void)?
    @ObservationIgnored var typing: Task<Void, Never>?
    /// The typed words that wait for the hands to rest (`typeCaption`).
    @ObservationIgnored var typedLine: (line: CaptionTrack.Line, text: String)?
    /// What `lineWords` were read from; another source makes them stale.
    @ObservationIgnored var lineWordsSource: TranscriptWordsSource?
    /// `tools recorder words` runs.
    var isReadingLineWords = false
    /// A cut by the transcript runs in `tools recorder apply`; its buttons wait for it.
    var isCuttingTranscript = false
    /// The Find tab's search of the text on the screen (EditorScreenFind.swift): the query, the moments it found (nil
    /// before a search), and why a search failed.
    var screenQuery = ""
    var screenHits: [ScreenHit]?
    var isSearchingScreen = false
    var screenSearchFailure: String?
    /// Whether the recording kept text off its screens (`hasScreenText`); nil until the Find tab first asks.
    var screenTextKnown: Bool?
    /// The moment last clicked in the Find tab.
    var selectedScreenHit: Int?
    /// A text that was just added, or double-clicked in the picture: what is typed next are its words, not keys of the window.
    var textToType: String?
    @ObservationIgnored var screenSearchRevision = 0
    /// Edit ops this window runs through `tools recorder apply`: their saved edit is this window's own change, so it is
    /// adopted without the banner of an outside edit.
    @ObservationIgnored var ownOpsRunning = 0 { didSet { if ownOpsRunning == 0 { takeMeanwhile() } } }
    /// The edit file as its watch saw it while a command of this window ran (`takeMeanwhile`).
    @ObservationIgnored var changedMeanwhile: EditProject?
    /// Runs with the name of each change of this window once it is saved ("Move Text").
    @ObservationIgnored var onSaved: ((String) -> Void)?
    /// The first picture of the movie stands on the player.
    var isDrawn = false
    /// Where the movie that is being built goes on; nil while none is built.
    @ObservationIgnored var keptUs: Int64?
    /// The newest seek that the player has not finished.
    @ObservationIgnored var seekID: UUID?
    /// How often the paused frame was drawn again.
    @ObservationIgnored var refreshes = 0
    /// The window around it says itself what changed: no banner, no flash and no jump for an edit from outside.
    @ObservationIgnored var isQuiet = false
    /// Which look's rules the model follows (which tool a choice opens). A test sets it, so it does not hang on a saved preference.
    @ObservationIgnored var isCutout = RecorderSkin.isCutout
    /// The window around a desk takes the click on the picture (EditorDesk).
    @ObservationIgnored var onClick: ((CGPoint, CGSize) -> Bool)?
    /// The window around a desk knows who else can take a look.
    @ObservationIgnored var copyPanel: ((ItemRef, @escaping () -> Void) -> CopyLookPanel?)?
    /// The second of the source that the playhead stood on last (restUs).
    @ObservationIgnored var lastRestUs: Int64 = 0
    /// What lay under the last click on the picture, so that a second one takes the thing below.
    @ObservationIgnored var clicks = HandleStack<ItemRef>()
    /// The width over the height of the files that layers show, by their names.
    var fileShapes: [String: Double] = [:]
    /// Pixels of the timeline per second; the transport's slider sets it.
    var pointsPerSecond: Double = 0

    /// `link` is the connection to the recorder service: the recorder host's, or a test's.
    init(project: EditProject, store: ProjectStore, link: @escaping @MainActor () -> RecorderServiceLink? = { RecorderServiceHost.shared }) {
        self.project = project
        self.store = store
        session = EditorSession(path: store.url.path, host: link)
        cursor = CursorTrack.load(project.source.cursor)
        zoom = ZoomState(project: project, cursor: cursor)
        hasTranscript = zoom.hasCaptions
        recordingMarkers = Self.readMarkers(video: project.source.video)
        commentsStore = ReviewCommentsStore(video: project.source.video)
        reviewComments = commentsStore.comments
        transcriptWatch = FileWatch(url: CaptionTrack.cacheURL(video: project.source.video))
        titleWatch = FileWatch(url: URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
            .appendingPathComponent("recording.json"))
        displayPlan = DisplayPlan.read(video: project.source.video)
        asset = AVURLAsset(url: URL(fileURLWithPath: project.source.video))
        player.actionAtItemEnd = .pause
        let interval = CMTime(value: 1, timescale: 30)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            MainActor.assumeIsolated {
                // Until a seek is done the player tells where it was: a movie that it just got stands at 0.
                guard let self, self.seekID == nil else { return }
                self.playbackTick(outUs: Int64((time.seconds * 1_000_000).rounded()), playing: self.player.rate != 0)
            }
        }
        // The last tick of a movie can come before the player stops, and then only the player itself says that it did.
        playerWatch = player.observe(\.rate) { [weak self] _, _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.followPlayer() } }
        }
        store.onExternalChange = { [weak self] next in self?.fileChanged(next) }
        store.watch()
        updateLayerRows()
        updateSoundRows()
        session.onOpened = { [weak self] next in
            self?.sessionOpened(next)
            self?.readSourceAudioFacts()
        }
        session.onOutsideChange = { [weak self] changed in self?.outsideChanged(action: changed.action) }
        session.start()
        commentsStore.onChange = { [weak self] comments in self?.reviewComments = comments }
        commentsStore.watch()
        transcriptWatch.onChange = { [weak self] in self?.transcriptWritten() }
        transcriptWatch.start()
        shownTitle = title
        titleWatch.onChange = { [weak self] in self?.titleWritten() }
        titleWatch.start()
        let video = URL(fileURLWithPath: project.source.video)
        filmstrip.load(video: video, durationUs: project.source.durationUs)
        waveform.onLoaded = { [weak self] in self?.updateOverview() }
        waveform.load(video: video)
        loadAudioTrackCount(video)
        loadNominalFps(asset)
        rebuild()
    }

    /// The recording's title from its manifest (the name the library shows), else its folder's name. A clip and a video of
    /// clips have a manifest of their own beside the movie. A movie without any has the name of its file.
    var title: String { Self.readTitle(video: project.source.video) }

    private func titleWritten() {
        let now = title
        guard now != shownTitle else { return }
        shownTitle = now
        onTitleChange?(now)
    }

    static func readTitle(video: String) -> String {
        let span = HubPerf.begin("recorder.manifest.title")
        defer { span.end() }
        let url = URL(fileURLWithPath: video)
        let folder = url.deletingLastPathComponent()
        func manifest(_ name: String) -> Data? { try? Data(contentsOf: folder.appendingPathComponent(name)) }
        let recording = manifest("recording.json")
        if let data = recording ?? manifest("clip.json") ?? manifest("compilation.json"),
           let title = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["title"] as? String,
           !title.trimmingCharacters(in: .whitespaces).isEmpty { return title }
        return recording == nil ? url.lastPathComponent : folder.lastPathComponent
    }
    var durationUs: Int64 { project.outputDurationUs }

    /// When the current playback started: the wall clock, the output time and the renderer's frame count.
    @ObservationIgnored var playStart: (date: Date, outUs: Int64, frames: Int)?

    /// One frame of the preview's movie (its `exportFps`), set by each render; 60 fps until the first.
    @ObservationIgnored var frameUs = EditRenderer.defaultFrameUs

    /// The scale at which the whole edit fits the timeline's width; the timeline keeps it current.
    @ObservationIgnored var fittedPointsPerSecond: Double = 100
    /// The fitted scale of the moment in which a hand took the end of a piece. The trim makes the movie shorter, and a
    /// timeline that fitted itself anew with each step ran away from the hand.
    var heldPointsPerSecond: Double?

    /// The moments marked while it recorded (`recording.json` settings.markers), at source microseconds.
    private(set) var recordingMarkers: [(us: Int64, label: String)] = []

    /// The part to export, in output microseconds (I and O at the playhead); not saved, so the edit stays whole.
    var partInUs: Int64?
    var partOutUs: Int64?
    /// The range dragged on the frames lane (output microseconds); its popover offers what to do with it.
    var timelineRange: TimelineRange?

    /// Where the last drag snapped, in source microseconds, for the guide line; nil while nothing snaps.
    var snapGuideUs: Int64?

    /// The movie's sound tracks (a recording with the system sound and the microphone has two).
    var audioTrackCount = 0 {
        didSet { updateSoundRows() }
    }

    /// The movie track's nominal frame rate, which sets the export's rate and so its H.264 size budget
    /// (`EditRenderer.plannedOutput`); nil while it loads, which guesses 60.
    var sourceNominalFps: Double?

    var isMarkingClicks = false

    /// The loudness `normalize` measured at volume 1, in LUFS; nil until it ran in this window.
    var measuredLufs: Double?

    /// The window's MP4 export while it runs; a GIF or WebM runs in `tools` and cannot be stopped from here.
    var exportTask: Task<Void, Never>?
    var exportCancelled = false

    /// What the Export tab lists before an export, for the edit as saved at `checkedRevision`.
    var issues: [EditIssue] = []
    var checkedRevision: Int?
    /// Why the last check gave no answer; nil while it did.
    var checkFailure: String?
    /// The revision the shown issues belong to, once the check answered (a snapshot waits for it).
    var issuesRevision: Int?

    func show(_ text: String, error: Bool) {
        notice = text
        noticeTone = error ? .error : .success
    }

    /// What is no success: a hint, work that began, or an answer as "Nothing to undo".
    func hint(_ text: String) {
        notice = text
        noticeTone = .info
    }

    func close() {
        flushTyping()
        renderTask?.cancel()
        renderID = nil
        renderedPreview = nil
        fileWaveforms.values.forEach { $0.cancel() }
        waveform.cancel()
        finishGesture()
        session.stop()
        store.stopWatching()
        commentsStore.stopWatching()
        transcriptWatch.stop()
        titleWatch.stop()
        transcriptReload?.cancel()
        player.pause()
        if let timeObserver { player.removeTimeObserver(timeObserver) }
        timeObserver = nil
        playerWatch = nil
    }
}

// MARK: - Timeline rows

extension EditorModel {
    private func updateLayerRows() {
        let span = HubPerf.begin("recorder.layers.rows", "\(project.clips.count) clips")
        defer { span.end() }
        rowClips = TimelineMap.placed(project)
        layerRows = EditorLayerRow.rows(in: project, clips: rowClips)
        layerRowIDs = layerRows.map(\.id)
        layersByID = Dictionary(uniqueKeysWithValues: layerRows.map { ($0.id, $0) })
        if case let .layer(id) = selection, layersByID[id] == nil { selection = .none }
        let files = layerRows.reduce(into: [String: String]()) { all, row in
            if let media = row.media, media.source != .movie { all[row.id] = path(of: media) }
        }
        if files != layerFiles {
            layerFiles = files
            lookForLayerFiles()
        }
    }

    /// The file of a layer stands beside the movie, or it has its whole path.
    func path(of layer: EditProject.MediaLayer) -> String {
        URL(fileURLWithPath: layer.file, relativeTo: URL(fileURLWithPath: project.source.video).deletingLastPathComponent()).path
    }

    /// Which files of the layers are gone, read on a background queue: such a file can lie on a slow volume.
    func lookForLayerFiles() {
        layerFilesLook?.cancel()
        let files = layerFiles
        layerFilesLook = Task { [weak self] in
            let gone = await Task.detached(priority: .utility) { Set(files.filter { !FileManager.default.fileExists(atPath: $0.value) }.keys) }.value
            guard let self, !Task.isCancelled else { return }
            let isBack = lostLayers.contains { files[$0] != nil && !gone.contains($0) }, wentAway = !gone.isDisjoint(with: foundLayers)
            foundLayers = Set(files.keys).subtracting(gone)
            guard gone != lostLayers else { return }
            lostLayers = gone
            // The movie was built without the file that is back, or with the one that went away: the stage shows what the export has.
            if isBack || wentAway { rebuild() }
        }
    }

    var inspectedLayer: EditorLayerRow? {
        guard shows(.picture) else { return nil }
        if case let .layer(id) = selection { return layersByID[id] }
        // The page of the new look shows the values of a layer only when one is chosen.
        return !isCutout && project.layers?.media.isEmpty == false ? layerRows.first : nil
    }

    func selectLayer(_ id: String) {
        guard layersByID[id] != nil else { return }
        selection = .layer(id)
        tool = .picture
    }

    /// Whether the controls of this tool are on the screen: its page, or the classic tab that has them.
    func shows(_ tool: EditorToolID) -> Bool { isCutout ? self.tool == tool : tab.tools.contains(tool) }

    /// Refreshing discovery can remove a replacement as well as introduce one.
    func adoptSourceAudioFacts(_ facts: EditProject.AudioFacts, for video: String) {
        guard project.source.video == video, project.audio.lanes == nil, sourceAudioFacts != facts else { return }
        let inputsChanged = (sourceAudioFacts?.mixedFrom ?? []) != facts.mixedFrom
        sourceAudioFacts = facts
        updateSoundRows()
        if inputsChanged { rebuild() }
    }

    func readSourceAudioFacts() {
        // An older frames edit can still have separate sound files. Ask the session that prepared them,
        // using the existing window hold. Merely opening its inspector must never write audio.lanes.
        let video = project.source.video
        guard project.audio.lanes == nil, URL(fileURLWithPath: video).lastPathComponent == "proxy.mp4" else { return }

        if !session.isOnline {
            // Standalone editors also use the recorder's source discovery (including segmented microphone files).
            // Pass a JSON string literal as one argv argument so every filename is data in the REPL call.
            guard let path = try? JSONEncoder().encode(video) else { return }
            let script = "nodeRepl.write(JSON.stringify(await movies.open(\(String(decoding: path, as: UTF8.self))).audioLanes()))"
            runToolsCommand(["node-repl", "run", "--toolset", "movies", script]) { [weak self] status, stdout, _ in
                guard let self, !self.session.isOnline, status == 0,
                      let json = stdout.split(separator: "\n").first(where: { $0.hasPrefix("[") }),
                      let lanes = try? JSONDecoder().decode([EditProject.AudioLane].self, from: Data(json.utf8)) else { return }
                let inputs: [EditProject.AudioFacts.Mixed] = lanes.compactMap { lane in
                    guard lane.source == .mic || lane.source == .system, let file = lane.file else { return nil }
                    return .init(source: lane.source, file: file, offsetMs: lane.offsetMs)
                }
                self.adoptSourceAudioFacts(.init(movieTracks: self.audioTrackCount, mixedFrom: inputs), for: video)
            }
            return
        }
        struct OpenFacts: Decodable { var audioFacts: EditProject.AudioFacts? }
        session.call("session.open", ["path": session.path, "holder": session.holder]) { [weak self] result in
            if case let .success(value) = result,
               let facts = try? RecorderProtocol.decode(OpenFacts.self, from: value).audioFacts {
                self?.adoptSourceAudioFacts(facts, for: video)
            }
        }
    }

    private func updateSoundRows() {
        let span = HubPerf.begin("recorder.sound.rows")
        defer { span.end() }
        let video = URL(fileURLWithPath: project.source.video)
        let folder = video.deletingLastPathComponent()
        let facts = sourceAudioFacts ?? .init(movieTracks: audioTrackCount, mixedFrom: [])
        let lanes = project.audioLanes(facts: facts)
        var files: [URL: Waveform] = [:]
        soundRows = lanes.map { lane in
            let clip = lane.source == .voiceover
                ? EditProject.voiceover(forLaneID: lane.id, in: project.audio.voiceovers ?? []) : nil
            let music = lane.source == .music ? project.audio.music : nil
            let file = lane.file ?? clip?.file ?? music?.file
            var wave = waveform
            if let file {
                let url = URL(fileURLWithPath: file, relativeTo: folder).standardizedFileURL
                if let cached = files[url] ?? fileWaveforms[url] { wave = cached }
                else {
                    wave = Waveform(span: "recorder.waveform")
                    wave.onLoaded = { [weak self] in self?.updateOverview() }
                    wave.load(video: url)
                }
                files[url] = wave
            }
            return EditorSoundRow(lane: lane, waveform: wave, voiceover: clip, music: music,
                                  mixed: video.lastPathComponent == "proxy.mp4" && lane.track == 0 && lane.name == nil)
        }
        for (url, wave) in fileWaveforms where files[url] == nil { wave.cancel() }
        fileWaveforms = files
        let sources = soundRows.filter { $0.lane.source != .voiceover && $0.lane.source != .music }
        let audible = sources.filter { !$0.lane.muted && $0.lane.volume > 0 }
        overviewMuted = !project.audio.include || audible.isEmpty
        overviewRows = overviewMuted ? sources : audible
        updateOverview()
    }

    /// Fold the recorded inputs once per load or edit. Scrolling reads the same 1,200 buckets at any zoom.
    private func updateOverview() {
        let span = HubPerf.begin("recorder.sound.overview", "\(overviewRows.count) rows")
        defer { span.end() }
        let duration = project.source.durationUs
        guard !overviewRows.isEmpty, duration > 0 else { overviewPeaks = []; return }
        let buckets = 1200
        overviewPeaks = (0..<buckets).map { index in
            let lo = Int64(Double(duration) * Double(index) / Double(buckets))
            let hi = Int64(Double(duration) * Double(index + 1) / Double(buckets))
            return overviewRows.reduce(Float.zero) { peak, row in
                max(peak, row.peak(source: lo..<hi, output: 0..<0) * Float(overviewMuted ? 1 : row.lane.volume))
            }
        }
    }

    func toggleMute(_ row: EditorSoundRow) {
        edit([.audioLane(.init(id: row.id, muted: !row.lane.muted))])
    }

    // The editor's window-level M shortcut normally opens the comment prompt. A focused sound row owns M.
    func commentPrompt() {
        if let focus = focusedEditorRow, !focus.isLayer, NSApp.currentEvent?.type == .keyDown,
           NSApp.currentEvent?.charactersIgnoringModifiers?.lowercased() == "m",
           let row = soundRows.first(where: { $0.id == focus.id }) {
            toggleMute(row)
        } else {
            commentPrompt(range: nil)
        }
    }
}

// MARK: - Preview problem

/// Why the preview shows no picture, in the editor's words: what happened, what to do, and the system's own text for
/// the Details disclosure.
struct PreviewProblem: Equatable {
    let title: String
    let advice: String
    let detail: String
}

extension EditorModel {
    /// The preview could not be built: the old picture goes, the reason shows in its place, and VoiceOver hears it.
    func previewFailed(_ error: Error) {
        HubPerf.log("recorder.editor.render failed: \(error.localizedDescription)")
        player.pause()
        player.replaceCurrentItem(with: nil)
        let problem = Self.previewProblem(error, video: project.source.video,
                                          fileExists: FileManager.default.fileExists(atPath: project.source.video))
        previewProblem = problem
        AccessibilityNotification.Announcement("\(problem.title). \(problem.advice)").post()
    }

    /// Reads the movie again and builds the preview anew (the Try again button).
    func retryPreview() {
        previewProblem = nil
        reloadMovie()
    }

    /// Each cause its own sentence. AVFoundation answers a cut-short or damaged file with "Cannot Open" (-11829) or
    /// "unknown error" (-11800), which say nothing to a person, so they go to Details only.
    nonisolated static func previewProblem(_ error: Error, video: String, fileExists: Bool) -> PreviewProblem {
        let name = URL(fileURLWithPath: video).lastPathComponent
        let nsError = error as NSError
        var detail = "\(error.localizedDescription) (\(nsError.domain) \(nsError.code))"
        if let reason = nsError.localizedFailureReason { detail += "\n\(reason)" }
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? NSError {
            detail += "\n\(underlying.localizedDescription) (\(underlying.domain) \(underlying.code))"
        }
        detail += "\n\(video)"
        guard fileExists else {
            return PreviewProblem(title: "The movie file is missing", advice: "\(name) was moved or deleted. Put it back, then try again.",
                                  detail: detail)
        }
        switch error as? EditRenderer.RenderError {
        case .noVideoTrack:
            return PreviewProblem(title: "This movie has no picture", advice: "\(name) holds no video track, so there is nothing to show.",
                                  detail: detail)
        case .emptyEdit:
            return PreviewProblem(title: "The edit keeps nothing of the movie", advice: "Every part is cut. ⌘Z brings the last cut back.",
                                  detail: detail)
        case .badComposition:
            return PreviewProblem(title: "The preview cannot show this movie",
                                  advice: "Its frame rate or picture size is not one the preview can play.", detail: detail)
        case nil:
            return PreviewProblem(title: "This movie cannot be read",
                                  advice: "\(name) may be cut short, damaged or still being written. Try again once it is complete.",
                                  detail: detail)
        }
    }
}
