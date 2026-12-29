import AVFoundation
import AppKit
import Observation
import SwiftUI
import UniformTypeIdentifiers

/// The playhead, kept apart from the model so that only the views that show the time re-render 30 times a second
/// while a movie plays (the transport's clock and the timeline's red line), never the inspector or the lanes.
@MainActor
@Observable
final class PlayheadClock {
    var outUs: Int64 = 0
}

/// One step of the editor's undo: the edit as it was before a change, or a display switch, which changed the proxy
/// movie and not the edit file, so its undo is the recorder's display undo (proxy.undo.json).
enum UndoStep: Equatable {
    case edit(EditProject)
    case display(DisplaySwitchStep)

    /// A step of the edit the service keeps; a display switch is the window's own.
    var isEdit: Bool {
        if case .edit = self { return true }
        return false
    }
}

/// A display switch as an undo step: the frames recording's display plan before and after it.
struct DisplaySwitchStep: Equatable {
    let before: DisplayPlan
    let after: DisplayPlan
}

/// One selection for the whole editor, so ⌫, Esc, the lanes and the inspector agree on what is selected.
enum EditorSelection: Equatable {
    case none
    case layer(String)
    case clip(String)
    case zoom(String)
    case redaction(String)
    case text(String)
    case shape(String)
    /// A nil id identifies a recording marker, which the edit cannot remove.
    case marker(id: String?, atUs: Int64)
    /// A part where the camera bubble is hidden (Editor/EditorCamera.swift).
    case cameraHide(String)
}

extension InspectorTab {
    /// ⌘1 to ⌘9 in the rail's order; a tenth tab gets no key.
    var shortcutIndex: Int? {
        guard let index = Self.allCases.firstIndex(of: self), index < 9 else { return nil }
        return index + 1
    }
}

enum InspectorTab: String, CaseIterable, Identifiable {
    case zoom, clip, hide, text, style, cursor, captions, audio, export, find
    var id: String { rawValue }

    var symbol: String {
        switch self {
        case .zoom: "plus.magnifyingglass"
        case .clip: "film"
        case .hide: "eye.slash"
        case .text: "pencil.and.outline"
        case .style: "paintpalette"
        case .cursor: "cursorarrow.rays"
        case .captions: "captions.bubble"
        case .audio: "speaker.wave.2"
        case .export: "square.and.arrow.up"
        case .find: "text.magnifyingglass"
        }
    }

    var title: String {
        switch self {
        case .zoom: "Zoom"
        case .clip: "Clips"
        case .hide: "Hide and Spotlight"
        case .text: "Annotate"
        case .style: "Style"
        case .cursor: "Cursor and Clicks"
        case .captions: "Captions and Shortcuts"
        case .audio: "Audio"
        case .export: "Export"
        case .find: "Find on Screen"
        }
    }
}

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
    private(set) var soundRows: [EditorSoundRow] = []
    @ObservationIgnored private var overviewRows: [EditorSoundRow] = []
    private(set) var overviewPeaks: [Float] = []
    private(set) var overviewMuted = false
    @ObservationIgnored var focusedEditorRow: EditorRowFocus?
    var requestedRowFocus: EditorRowFocus?
    @ObservationIgnored private var fileWaveforms: [URL: Waveform] = [:]
    private var sourceAudioFacts: EditProject.AudioFacts?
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
    let filmstrip = Filmstrip()
    let waveform = Waveform()
    @ObservationIgnored let player = AVPlayer()
    @ObservationIgnored let zoom: ZoomState
    @ObservationIgnored private var asset: AVURLAsset
    @ObservationIgnored private var timeObserver: Any?
    @ObservationIgnored private var renderTask: Task<Void, Never>?
    @ObservationIgnored private var renderID: UUID?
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

    var selection: EditorSelection = .none
    /// The banners of the last edits written from outside the window (EditorChangeFeed.swift).
    var changes: [EditChange] = []
    @ObservationIgnored private var renderWarnings: Set<RenderWarnings.Entry> = []
    @ObservationIgnored private var renderedPreview: EditRenderer.Rendered?
    /// Each banner's removal, cancelled while the pointer rests on it (`holdBanner`).
    @ObservationIgnored var bannerTimers: [UUID: Task<Void, Never>] = [:]
    /// A counter per zoom, hidden part, text or shape id: its timeline segment flashes each time it rises.
    var flashes: [String: Int] = [:]
    /// Rises when an outside edit changed the whole picture, so the preview flashes.
    var previewFlash = 0
    var tab: InspectorTab = .zoom
    private(set) var isPlaying = false
    var canUndo = false
    var canRedo = false
    /// True while a continuous change is open (not one undo step yet).
    var edited = false
    var exportProgress: Double?
    var notice: String?
    var noticeIsError = false
    /// Why the preview has no picture (the movie cannot be read, the edit keeps nothing); the preview shows it in place
    /// of the picture with Try Again. Nil while the preview plays.
    var previewProblem: PreviewProblem?
    /// A `tools recorder apply` step runs (Remove Still Parts); its button shows progress and does not start another.
    private(set) var isRemovingIdle = false
    /// `tools recorder apply` measures the loudness (Normalize).
    private(set) var isNormalizing = false
    /// `tools transcribe` runs for the captions.
    private(set) var isTranscribing = false
    /// The movie has a cached transcript, so captions can be drawn.
    var hasTranscript = false
    /// Each transcript line's words as `tools recorder words` splits them, for the Captions tab's word pick; nil until
    /// read (EditorTranscriptCuts.swift).
    var lineWords: [TranscriptLineWords]?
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
    @ObservationIgnored var screenSearchRevision = 0
    /// Edit ops this window runs through `tools recorder apply`: their saved edit is this window's own change, so it is
    /// adopted without the banner of an outside edit.
    @ObservationIgnored var ownOpsRunning = 0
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
                guard let self else { return }
                self.playbackTick(outUs: Int64((time.seconds * 1_000_000).rounded()), playing: self.player.rate != 0)
            }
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

    /// The recording's title from its manifest (the name the library shows), else its folder's name, else the file's.
    var title: String { Self.readTitle(video: project.source.video) }

    private func titleWritten() {
        let now = title
        guard now != shownTitle else { return }
        shownTitle = now
        onTitleChange?(now)
    }

    static func readTitle(video: String) -> String {
        let url = URL(fileURLWithPath: video)
        let folder = url.deletingLastPathComponent()
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("recording.json")) else { return url.lastPathComponent }
        let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        if let title = root?["title"] as? String, !title.trimmingCharacters(in: .whitespaces).isEmpty { return title }
        return folder.lastPathComponent
    }
    var durationUs: Int64 { project.outputDurationUs }

    // MARK: - Playback

    /// The player's time, 30 times a second while it plays. Each write of `clock.outUs` runs a SwiftUI update and a
    /// layout of the whole window, so a playing tick writes only when the screen would
    /// show it: the clock's tenth of a second, or the playhead a point further at the timeline's scale. A fitted 37-minute
    /// meeting moves its playhead a point every 1.7 s, so 2 ticks in 3 drew nothing. A pause, a seek and a stopped
    /// player always write the exact time.
    func playbackTick(outUs: Int64, playing: Bool) {
        let scale = pointsPerSecond > 0 ? pointsPerSecond : fittedPointsPerSecond
        if !playing || isPlaying != playing || Self.tickShows(from: clock.outUs, to: outUs, pointsPerSecond: scale) {
            clock.outUs = outUs
        }
        isPlaying = playing
    }

    /// True when the clock label (tenths of a second, rounded down) or the playhead (a point at `pointsPerSecond`) moves.
    nonisolated static func tickShows(from old: Int64, to new: Int64, pointsPerSecond: Double) -> Bool {
        if max(0, old) / 100_000 != max(0, new) / 100_000 { return true }
        return abs(Double(new - old)) / 1_000_000 * pointsPerSecond >= 1
    }

    func togglePlay() {
        if player.rate != 0 {
            player.pause()
            logPlayback()
        } else {
            if clock.outUs >= durationUs - 20_000 { seek(0) }
            playStart = (Date(), clock.outUs, zoom.framesDrawn)
            player.play()
        }
        isPlaying = player.rate != 0
    }

    /// J, K and L, as in every editor: L plays and each press doubles the speed (up to 4×), K pauses, J plays backwards
    /// when the movie can (each press doubles too) and otherwise steps back a second.
    func shuttle(_ key: Character) {
        switch key {
        case "k":
            if player.rate != 0 { togglePlay() }
        case "l":
            if player.rate <= 0 {
                if player.rate < 0 { player.pause() }
                togglePlay()
            } else {
                player.rate = min(4, player.rate * 2)
            }
        case "j":
            if player.currentItem?.canPlayReverse == true {
                player.rate = player.rate < 0 ? max(-4, player.rate * 2) : -1
            } else {
                player.pause()
                seek(max(0, clock.outUs - 1_000_000))
            }
        default:
            return
        }
        isPlaying = player.rate != 0
    }

    /// When the current playback started: the wall clock, the output time and the renderer's frame count.
    @ObservationIgnored private var playStart: (date: Date, outUs: Int64, frames: Int)?

    /// How smooth the run that just paused played: the frames the renderer drew against the frames its stretch of
    /// the edit holds at the composition's rate, and how far the playhead ran against the wall clock. A composition
    /// item has no access log, so the counts are the renderer's own. Read with
    /// `rg recorder.editor.playback ~/.genesis-tools/logs/app-perf.log`.
    private func logPlayback() {
        guard let start = playStart else { return }
        playStart = nil
        let wall = Date().timeIntervalSince(start.date)
        let played = Double(clock.outUs - start.outUs) / 1_000_000
        guard wall > 0.2, played > 0 else { return }
        let frame = player.currentItem?.videoComposition?.frameDuration.seconds ?? 0
        let fps = frame > 0 ? 1 / frame : 60
        let drawn = zoom.framesDrawn - start.frames
        let expected = Int((played * fps).rounded())
        let looks = [project.frame != nil ? "frame" : nil, project.cursor?.show != false ? "cursor" : nil,
                     project.captions?.show == true ? "captions" : nil, project.keys?.show == true ? "keys" : nil,
                     (project.redactions?.isEmpty == false) ? "\(project.redactions?.count ?? 0) redactions" : nil].compactMap { $0 }
        HubPerf.log("recorder.editor.playback played \(String(format: "%.1f", played)) s in \(String(format: "%.1f", wall)) s, drew \(drawn) of \(expected) frames (\(String(format: "%.0f", Double(drawn) / max(0.1, wall))) fps), \(project.source.width)×\(project.source.height) source, \(project.zooms.count) zooms, looks: \(looks.isEmpty ? "none" : looks.joined(separator: ", "))")
    }

    func seek(_ outUs: Int64) {
        let clamped = min(max(0, outUs), durationUs)
        clock.outUs = clamped
        player.seek(to: EditRenderer.us(clamped), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    /// One frame of the preview's movie (its `exportFps`), set by each render; 60 fps until the first.
    @ObservationIgnored private(set) var frameUs = EditRenderer.defaultFrameUs

    func step(frames: Int) {
        player.pause()
        seek(Self.steppedUs(from: clock.outUs, frames: frames, frameUs: frameUs))
    }

    /// The frames a second at a frame of `frameUs` (30 for 33 333 µs).
    nonisolated static func framesPerSecond(frameUs: Int64) -> Int {
        max(1, Int((1_000_000 / Double(max(1, frameUs))).rounded()))
    }

    /// `frames` frames on from `fromUs` on the movie's frame grid (frame n starts at n / fps s, as the composition
    /// draws them): a clock between two frames counts from the frame it shows, so every press shows a new frame.
    nonisolated static func steppedUs(from fromUs: Int64, frames: Int, frameUs: Int64) -> Int64 {
        let fps = Double(framesPerSecond(frameUs: frameUs))
        let position = Double(fromUs) * fps / 1_000_000
        // Within a thousandth of a frame counts as on it: grid times are rounded to whole µs.
        let shown = frames >= 0 ? (position + 0.001).rounded(.down) : (position - 0.001).rounded(.up)
        return Int64(((shown + Double(frames)) * 1_000_000 / fps).rounded())
    }

    /// The arrow keys: with a shape selected they nudge it by 0.2 % of the picture (⇧: 2 %); otherwise ← and → step
    /// a frame (⇧: a second) and ↑ ↓ do nothing. Esc deselects, which gives the keys back to the frame steps.
    func arrowKey(dx: Int, dy: Int, shift: Bool) {
        if dy != 0, let focus = focusedEditorRow {
            let ids = focus.isLayer ? layerRows.map(\.id) : soundRows.map(\.id)
            if let i = ids.firstIndex(of: focus.id), ids.indices.contains(i + dy) {
                let next = focus.withID(ids[i + dy])
                requestedRowFocus = next
                if next.isLayer { selectLayer(next.id) }
            }
            return
        }
        if let id = selectedShape {
            let amount = shift ? 0.02 : 0.002
            nudgeShape(id, dx: Double(dx) * amount, dy: Double(dy) * amount)
            return
        }

        if dx != 0 { step(frames: dx * (shift ? Self.framesPerSecond(frameUs: frameUs) : 1)) }
    }

    /// ⌥← and ⌥→: the selected zoom, hidden part, text, shape or camera part starts `byUs` earlier or later, its
    /// length kept (the `retime` op's `by`, which holds it inside the recording; a zoom stays clear of the others).
    /// Key repeats are one move and one undo step. A clip or no selection says what to select.
    func moveSelectionInTime(byUs delta: Int64) {
        let id: String
        switch selection {
        case let .zoom(item), let .redaction(item), let .text(item), let .shape(item), let .cameraHide(item): id = item
        case .clip, .marker, .layer, .none:
            show("Select a zoom, hidden part, text or shape to move it in time.", error: false)
            return
        }
        let key = "move:\(id)"
        let offset = (gesture?.key == key ? gesture?.offsetUs ?? 0 : 0) + delta
        continuous(key, [.retime(EditOp.Retime(id: id, by: EditOpDiff.seconds(offset)))])
        gesture?.offsetUs = offset
    }

    /// One zoom, hidden part, text or shape on the timeline, for walking them in time order.
    struct TimelineItem: Equatable {
        let selection: EditorSelection
        /// Where it starts in the output, so a part inside a cut sorts where its first shown frame plays.
        let startUs: Int64
    }

    /// Every zoom, hidden part, text and shape, ordered by output start (ties keep the lane order, top lane first).
    var timelineItems: [TimelineItem] {
        func at(_ sourceUs: Int64) -> Int64 { TimelineMap.outputTime(ofSource: sourceUs, in: project) ?? sourceUs }
        let items: [TimelineItem] =
            project.zooms.map { TimelineItem(selection: .zoom($0.id), startUs: at($0.startUs)) }
            + (project.redactions ?? []).map { TimelineItem(selection: .redaction($0.id), startUs: at($0.startUs)) }
            + (project.texts ?? []).map { TimelineItem(selection: .text($0.id), startUs: at($0.startUs)) }
            + (project.shapes ?? []).map { TimelineItem(selection: .shape($0.id), startUs: at($0.startUs)) }
        return items.enumerated().sorted { ($0.element.startUs, $0.offset) < ($1.element.startUs, $1.offset) }.map(\.element)
    }

    /// The item after (or before) `current` in `items`; with nothing of the timeline selected, the first item that
    /// starts at or after the playhead (or the last one that starts before it). Nil at either end, with no wrap.
    nonisolated static func adjacent(in items: [TimelineItem], current: EditorSelection, playheadUs: Int64, forward: Bool) -> TimelineItem? {
        if let index = items.firstIndex(where: { $0.selection == current }) {
            let next = index + (forward ? 1 : -1)
            return items.indices.contains(next) ? items[next] : nil
        }
        return forward ? items.first { $0.startUs >= playheadUs } : items.last { $0.startUs < playheadUs }
    }

    /// ⌥↓ and ⌥↑: select the next or previous zoom, hidden part, text or shape in time order, open its inspector tab
    /// and move the playhead to its start, so the keyboard alone can walk every edit.
    func selectAdjacentItem(forward: Bool) {
        let items = timelineItems
        guard !items.isEmpty else {
            show("There is no zoom, hidden part, text or shape to select.", error: false)
            return
        }
        guard let item = Self.adjacent(in: items, current: selection, playheadUs: clock.outUs, forward: forward) else {
            show(forward ? "This is the last item on the timeline." : "This is the first item on the timeline.", error: false)
            return
        }
        selection = item.selection
        switch item.selection {
        case .zoom: tab = .zoom
        case .redaction: tab = .hide
        case .text, .shape: tab = .text
        case .cameraHide: tab = .style
        case .clip, .marker, .layer, .none: break
        }
        player.pause()
        seek(item.startUs)
    }

    /// Moves a whole shape, or only its start (`point: 1`) or end (`point: 2`), held inside the picture.
    func nudgeShape(_ id: String, dx: Double, dy: Double, point: Int? = nil) {
        guard let shape = project.shapes?.first(where: { $0.id == id }) else { return }
        let xs = point == 1 ? [shape.x1] : point == 2 ? [shape.x2] : [shape.x1, shape.x2]
        let ys = point == 1 ? [shape.y1] : point == 2 ? [shape.y2] : [shape.y1, shape.y2]
        let mx = min(max(dx, -(xs.min() ?? 0)), 1 - (xs.max() ?? 1))
        let my = min(max(dy, -(ys.min() ?? 0)), 1 - (ys.max() ?? 1))
        updateShape(id) {
            if point != 2 { $0.x1 += mx; $0.y1 += my }
            if point != 1 { $0.x2 += mx; $0.y2 += my }
        }
    }

    // MARK: - Edits (EditorEdits.swift sends them)

    /// Which parts of the edit differ, for telling one continuous change from the next.
    nonisolated static func changedParts(_ a: EditProject, _ b: EditProject) -> [String] {
        var parts = EditParts.all.filter { $0.differs(a, b) }.map(\.key)
        // A count change (an add or a delete) is its own step, never part of a drag.
        // In typed steps: as one comparison of two tuples this took the type checker 5 s with the 26.5 SDK.
        let countsA: [Int?] = [a.zooms.count, a.redactions?.count, a.texts?.count, a.shapes?.count, a.clips.count, a.markers?.count]
        let countsB: [Int?] = [b.zooms.count, b.redactions?.count, b.texts?.count, b.shapes?.count, b.clips.count, b.markers?.count]
        let cameraA: Int? = a.camera?.hidden.count
        let cameraB: Int? = b.camera?.hidden.count
        let cameraChanged: Bool = (a.camera == nil) != (b.camera == nil) || cameraA != cameraB
        if countsA != countsB || cameraChanged { parts.append("count") }
        return parts
    }

    /// Whether the preview's movie must be made again for the change from `a` to `b`: an input changed that
    /// EditRenderer.render reads once per build. Those are the clips' spans and speeds (not their ids), the sound, the
    /// click sound's ticks, the canvas shape and the codec (outputSizes sizes the render from both), and the camera
    /// movie, layer files and their placement. Other picture edits reach the next frame through ZoomState.
    nonisolated static func needsNewMovie(_ a: EditProject, _ b: EditProject) -> Bool {
        a.clips.count != b.clips.count
            || zip(a.clips, b.clips).contains { $0.fromUs != $1.fromUs || $0.toUs != $1.toUs || $0.speed != $1.speed }
            || a.audio != b.audio
            || (a.clicks?.sound == true) != (b.clicks?.sound == true)
            || a.frame?.aspect?.ratio != b.frame?.aspect?.ratio
            || a.export.codec != b.export.codec
            || a.camera?.file != b.camera?.file
            || MediaLayers.needsNewMovie(a, b)
    }

    /// Whether the transcript's lines reach the preview's sound: the music ducks under them.
    nonisolated static func transcriptAffectsSound(_ project: EditProject) -> Bool {
        project.audio.music != nil && (project.audio.ducking?.transcript ?? true)
    }

    /// What ⌘Z would take back ("Move Text", "Delete Zoom"), for the Edit menu and the notice; nil when nothing.
    var undoName: String? { undoStack.last.map { name(of: $0, undoing: true).name } }
    var redoName: String? { redoStack.last.map { name(of: $0, undoing: false).name } }

    func name(of step: UndoStep, undoing: Bool) -> (name: String, tab: InspectorTab?) {
        switch step {
        case let .edit(other): undoing ? Self.changeName(from: other, to: project) : Self.changeName(from: project, to: other)
        case .display: ("Display Switch", nil)
        }
    }

    /// A name for the change from `a` to `b`, and the tab that shows it. An add or a delete says so; several kinds of
    /// change at once are "Changes".
    nonisolated static func changeName(from a: EditProject, to b: EditProject) -> (name: String, tab: InspectorTab?) {
        let parts = changedParts(a, b).filter { $0 != "count" }
        if let change = EditOpDiff.laneOrLayerUndoName(from: a, to: b, parts: parts) { return (change.name, change.tool.map { $0 == .picture ? .style : .audio }) }
        // A lane change pins items to their lanes too, so it touches several parts at once.
        if parts.contains("lanes") { return ("Lane Change", nil) }
        guard parts.count == 1, let part = EditParts.all.first(where: { $0.key == parts[0] }) else { return ("Changes", nil) }
        guard let count = part.count else { return (part.name, part.tab) }
        let counts = (count(a), count(b))
        let named = (part.name, part.tab)
        if part.key == "clips" { return (counts.1 > counts.0 ? "Split" : counts.1 < counts.0 ? "Delete Clip" : "Clip Change", .clip) }
        if counts.1 > counts.0 { return ("Add \(named.0)", named.1) }
        if counts.1 < counts.0 { return ("Delete \(named.0)", named.1) }
        return ("\(named.0) Change", named.1)
    }

    /// An undo or a redo names what it changed and opens the tab that shows it, so a change on a tab that is not
    /// open is never silent.
    func announce(_ verb: String, _ change: (name: String, tab: InspectorTab?)) {
        if let tab = change.tab, tab != self.tab { self.tab = tab }
        show("\(verb): \(change.name)", error: false)
    }

    /// ⌘Z on a display switch: the movie is made again with the plan from before. The step moves to the redo list at
    /// once, so an edit made while the movie is made lands above it; a failed remake moves it back.
    func undoDisplaySwitch(_ step: UndoStep, change: (name: String, tab: InspectorTab?)) {
        guard !isSwitchingDisplay else {
            show("The movie is still being made; undo again once it is ready.", error: false)
            return
        }
        guard let move = beginMove(undoing: true, counterpart: step) else { return }
        stepDisplaySwitch(undo: true, doing: "Undoing the display switch") { [weak self] made in
            guard let self else { return }
            if made { self.announce("Undid", change) } else { self.failMove(move) }
        }
    }

    func redoDisplaySwitch(_ step: UndoStep, change: (name: String, tab: InspectorTab?)) {
        guard !isSwitchingDisplay else {
            show("The movie is still being made; redo again once it is ready.", error: false)
            return
        }
        guard let move = beginMove(undoing: false, counterpart: step) else { return }
        stepDisplaySwitch(undo: false, doing: "Redoing the display switch") { [weak self] made in
            guard let self else { return }
            if made { self.announce("Redid", change) } else { self.failMove(move) }
        }
    }

    /// A display switch that made the proxy movie again: one undo step among the edit's own, so ⌘Z takes back the
    /// changes in the order they were made.
    func recordDisplaySwitch(before: DisplayPlan, after: DisplayPlan) {
        guard before != after else { return }
        undoStack.append(.display(DisplaySwitchStep(before: before, after: after)))
        if undoStack.count > 200 { undoStack.removeFirst() }
        redoStack.removeAll()
        historyGeneration += 1
        refreshUndoState()
    }

    func refreshUndoState() {
        canUndo = !undoStack.isEmpty || earlierSteps > 0
        canRedo = !redoStack.isEmpty
    }

    /// The scale at which the whole edit fits the timeline's width; the timeline keeps it current.
    @ObservationIgnored var fittedPointsPerSecond: Double = 100

    /// The timeline's scale times `factor`, from the fitted scale when it is at Fit (0); back below Fit is Fit.
    func zoomTimeline(by factor: Double) {
        let fitted = fittedPointsPerSecond
        let current = pointsPerSecond > 0 ? pointsPerSecond : fitted
        let next = min(400, max(10, current * factor))
        pointsPerSecond = factor < 1 && next <= fitted ? 0 : next
    }

    /// Source seconds of the playhead, as the ops take them.
    var playheadSourceSeconds: Double { EditOpDiff.seconds(TimelineMap.sourceTime(atOutput: clock.outUs, in: project)) }

    func splitAtPlayhead() {
        guard TimelineMap.canSplit(project, atOutput: clock.outUs) else {
            show("Nothing to split here: the playhead is at the edge of a clip.", error: false)
            return
        }
        edit([.split(EditOp.Split(at: playheadSourceSeconds))])
    }

    /// `[` / `]`: cuts the clip under the playhead from its start to here, or from here to its end.
    /// [ and ]: with a zoom, hidden part, text or shape selected, its start or end moves to the playhead; otherwise the
    /// clip under the playhead is trimmed there.
    func trimToPlayhead(_ side: TimelineMap.TrimSide) {
        let at = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        if let (id, span) = selectedSpan {
            // The playhead must be inside the selection, so [ and ] only ever shorten it.
            guard at > span.start, at < span.end else {
                show("Put the playhead inside the selection to trim it there.", error: false)
                return
            }
            let seconds = EditOpDiff.seconds(at)
            edit([.retime(side == .start ? EditOp.Retime(id: id, from: seconds) : EditOp.Retime(id: id, to: seconds))])
            return
        }
        guard TimelineMap.canSplit(project, atOutput: clock.outUs), let placed = TimelineMap.clip(atOutput: clock.outUs, in: project) else {
            show("Nothing to trim here: the playhead is at the edge of a clip.", error: false)
            return
        }
        let range = side == .start ? (placed.clip.fromUs, at) : (at, placed.clip.toUs)
        let playhead = side == .start ? placed.outStartUs : clock.outUs
        edit([.cut(EditOp.Cut(from: EditOpDiff.seconds(range.0), to: EditOpDiff.seconds(range.1)))]) { [weak self] _, _ in
            self?.seek(playhead)
        }
    }

    /// The id, start and end of the selected zoom, hidden part, text, shape or camera part; nil for a clip or nothing.
    private var selectedSpan: (String, (start: Int64, end: Int64))? {
        switch selection {
        case let .zoom(id): return project.zooms.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .redaction(id): return project.redactions?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .text(id): return project.texts?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .shape(id): return project.shapes?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .cameraHide(id): return project.camera?.hidden.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case .clip, .marker, .layer, .none: return nil
        }
    }

    func selectMarker(id: String?, atUs: Int64) {
        selection = .marker(id: id, atUs: atUs)
        if let out = TimelineMap.outputTime(ofSource: atUs, in: project) { seek(out) }
    }

    func deleteSelection() {
        let op: EditOp
        switch selection {
        case let .clip(id): op = .deleteClip(EditOp.DeleteClip(clip: id))
        case let .zoom(id): op = .unzoom(EditOp.Unzoom(id: id))
        case let .redaction(id): op = .unredact(EditOp.Unredact(id: id))
        case let .text(id): op = .untext(EditOp.Untext(id: id))
        case let .shape(id): op = .unshape(EditOp.Unshape(id: id))
        case let .layer(id):
            guard id != EditProject.cameraLayerID else {
                edit([.layer(.init(id: id, hidden: true))])
                return
            }
            op = .layerRemove(.init(id: id))
        case let .cameraHide(id): op = .cameraShow(EditOp.CameraShow(id: id))
        case let .marker(id, _):
            guard let id else {
                show("This marker belongs to the recording and cannot be deleted here.", error: false)
                return
            }
            deleteMarker(id)
            return
        case .none: return
        }
        let deleted = selection
        edit([op]) { [weak self] _, _ in
            if self?.selection == deleted { self?.selection = .none }
        }
    }

    /// A zoom from the playhead, two seconds long by default; the service places it after any zoom it would meet.
    func addZoom(atOutput outUs: Int64? = nil, durationUs: Int64 = 2_000_000, lane: String? = nil) {
        let start = TimelineMap.sourceTime(atOutput: outUs ?? clock.outUs, in: project)
        edit([.zoom(EditOp.Zoom(from: EditOpDiff.seconds(start), to: EditOpDiff.seconds(start + durationUs), lane: lane))]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { $0.zooms.map(\.id) }) else { return }
            self.selection = .zoom(id)
            self.tab = .zoom
        }
    }

    /// Corrects a caption line's words (nil drops the fix, "" hides the line): the `fixLine` op.
    func fixCaption(_ line: CaptionTrack.Line, text: String?) {
        let from = EditOpDiff.seconds(line.fromUs)
        if let text {
            edit([.fixLine(EditOp.FixLine(from: from, text: String(text.prefix(300)).trimmingCharacters(in: .whitespacesAndNewlines)))])
        } else {
            edit([.unfixLine(EditOp.UnfixLine(from: from))])
        }
    }

    /// Typing in a caption line goes through change(), as the Text tab's words do: the keystrokes are one gesture and
    /// one "Caption Fix" undo step, and EditOpDiff sends fixLine or unfixLine from the gesture's mark. Empty words keep
    /// the last fix (only the eye button hides a line), and the transcript's own words take the fix back.
    func typeCaption(_ line: CaptionTrack.Line, text: String) {
        change { $0.transcript = Self.typedCaption($0.transcript, line: line, text: text) }
    }

    nonisolated static func typedCaption(_ transcript: EditProject.TranscriptSettings?, line: CaptionTrack.Line,
                                         text: String) -> EditProject.TranscriptSettings? {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return transcript }
        var settings = transcript ?? .init()
        let key = EditProject.TranscriptSettings.key(line)
        if text == line.text { settings.fixes.removeValue(forKey: key) } else { settings.fixes[key] = text }
        return settings.fixes.isEmpty ? nil : settings
    }

    /// A copy of the selected zoom, hidden part, text, shape or camera part right after the original, selected (⌘D).
    func duplicateSelection() {
        let id: String
        switch selection {
        case let .zoom(item), let .redaction(item), let .text(item), let .shape(item), let .cameraHide(item): id = item
        case .clip, .marker, .layer, .none:
            show("Select a zoom, a hidden part or a text to duplicate it.", error: false)
            return
        }
        let kind = selection
        edit([.duplicate(EditOp.Duplicate(id: id))]) { [weak self] before, after in
            guard let self else { return }
            switch kind {
            case .zoom: Self.addedID(before, after, { $0.zooms.map(\.id) }).map { self.selection = .zoom($0) }
            case .redaction: Self.addedID(before, after, { ($0.redactions ?? []).map(\.id) }).map { self.selection = .redaction($0) }
            case .text: Self.addedID(before, after, { ($0.texts ?? []).map(\.id) }).map { self.selection = .text($0) }
            case .shape: Self.addedID(before, after, { ($0.shapes ?? []).map(\.id) }).map { self.selection = .shape($0) }
            case .cameraHide: Self.addedID(before, after, { ($0.camera?.hidden ?? []).map(\.id) }).map { self.selection = .cameraHide($0) }
            case .clip, .marker, .layer, .none: break
            }
        }
    }

    /// The redaction the Hide tab edits: the `.redaction` case of the one selection.
    var selectedRedaction: String? {
        get { if case let .redaction(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .redaction(newValue)
            } else if selectedRedaction != nil {
                selection = .none
            }
        }
    }

    /// The text the Text tab edits: the `.text` case of the one selection.
    var selectedText: String? {
        get { if case let .text(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .text(newValue)
            } else if selectedText != nil {
                selection = .none
            }
        }
    }

    /// A text at the top middle for 3 s from the playhead; the Text tab then writes and places it.
    func addText(_ text: String = "Title", atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil,
                 lead: Bool = true) {
        let start = Self.textStart(project: project, atOutput: outUs ?? clock.outUs, lengthUs: durationUs, lead: lead)
        let op = EditOp.Text(from: EditOpDiff.seconds(start), to: EditOpDiff.seconds(start + durationUs), text: text, lane: lane)
        edit([.text(op)]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.texts ?? []).map(\.id) }) else { return }
            self.selectedText = id
            self.tab = .text
        }
    }

    /// Where a text added at output time `outUs` starts in source time. At the playhead (`lead`) it fades in from its
    /// start (`ZoomState.texts`, in the movie as it plays), so it starts that much earlier in what plays and the paused
    /// frame shows it whole in a sped-up part too; never before the clip that plays at the playhead, because the time
    /// before it is cut. From a dragged range it starts where the range does, as every other kind the popover adds.
    nonisolated static func textStart(project: EditProject, atOutput outUs: Int64, lengthUs: Int64, lead: Bool) -> Int64 {
        let at = TimelineMap.sourceTime(atOutput: outUs, in: project)
        guard lead else { return at }
        let early = TimelineMap.sourceTime(atOutput: max(0, outUs - ZoomState.textFadeUs(lengthUs: lengthUs)), in: project)
        guard let clip = TimelineMap.clip(atOutput: outUs, in: project)?.clip else { return early }
        return min(at, max(clip.fromUs, early))
    }

    /// Each recording marker in the kept movie as a 2.5 s step title, "1. Open the settings", in one undo step: the
    /// REPL's titleMarkers() on the service.
    /// The step titles titleMarkers adds without the service, as markerTitleOps in project.ts does: one per marker
    /// in the kept movie, playing 2.5 s of the finished movie (a cut or a speed-up after the marker moves its end later
    /// in source time), ending by the next marker's title. A marker with a text starting within 0.1 s keeps it.
    nonisolated static func markerTitleTexts(_ markers: [(us: Int64, label: String)], in project: EditProject) -> [EditOp.Text] {
        let kept = markers.compactMap { marker in
            TimelineMap.outputTime(ofSource: marker.us, in: project).map { (marker: marker, outUs: $0) }
        }
        let starts = kept.map(\.marker.us)
        return kept.enumerated().compactMap { index, entry in
            let marker = entry.marker
            guard !(project.texts ?? []).contains(where: { abs($0.startUs - marker.us) <= 100_000 }) else { return nil }
            let nextUs = starts.first { $0 > marker.us } ?? project.source.durationUs
            let playedEndUs = TimelineMap.sourceTime(atOutput: entry.outUs + 2_500_000, in: project)
            let endUs = min(playedEndUs, nextUs, project.source.durationUs)
            guard endUs > marker.us else { return nil }
            return EditOp.Text(from: EditOpDiff.seconds(marker.us), to: EditOpDiff.seconds(endUs),
                text: String("\(index + 1). \(marker.label)".prefix(200)))
        }
    }

    func titleMarkers() {
        if !session.isOnline {
            let ops = Self.markerTitleTexts(markers.map { (us: $0.us, label: $0.label) }, in: project).map(EditOp.text)
            guard !ops.isEmpty else {
                show("No new marker titles in the kept movie.", error: false)
                return
            }
            edit(ops) { [weak self] _, _ in self?.tab = .text }
            return
        }
        movie("titleMarkers", argv: []) { [weak self] result, _ in
            guard let self else { return }
            switch result {
            case .success:
                self.tab = .text
                self.show("Added the step titles; ⌘Z takes them back.", error: false)
            case let .failure(failure): self.show(failure.reason, error: false)
            }
        }
    }

    var selectedShape: String? {
        get { if case let .shape(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .shape(newValue)
            } else if selectedShape != nil {
                selection = .none
            }
        }
    }

    /// A 3 s arrow, box or circle from the playhead; the service places it where the pointer is then (an arrow
    /// points at it, a box or circle goes round it), else in the middle.
    func addShape(_ kind: EditProject.ShapeKind, atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        let start = TimelineMap.sourceTime(atOutput: outUs ?? clock.outUs, in: project)
        let op = EditOp.Shape(from: EditOpDiff.seconds(start), to: EditOpDiff.seconds(start + durationUs), kind: kind, lane: lane)
        edit([.shape(op)]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.shapes ?? []).map(\.id) }) else { return }
            self.selectedShape = id
            self.tab = .text
        }
    }

    func updateShape(_ id: String, _ change: (inout EditProject.Shape) -> Void) {
        self.change { project in
            guard var list = project.shapes, let index = list.firstIndex(where: { $0.id == id }) else { return }
            change(&list[index])
            project.shapes = list
        }
    }

    /// The shape starts at the playhead and keeps its length.
    func moveShapeStart(_ id: String) {
        edit([.retime(EditOp.Retime(id: id, at: playheadSourceSeconds))])
    }

    func deleteShape(_ id: String) {
        if selectedShape == id { selectedShape = nil }
        edit([.unshape(EditOp.Unshape(id: id))])
    }

    func updateText(_ id: String, _ change: (inout EditProject.TextNote) -> Void) {
        self.change { project in
            guard var list = project.texts, let index = list.firstIndex(where: { $0.id == id }) else { return }
            change(&list[index])
            project.texts = list
        }
    }

    func deleteText(_ id: String) {
        if selectedText == id { selectedText = nil }
        edit([.untext(EditOp.Untext(id: id))])
    }

    /// How the source picture maps onto the canvas at the playhead, as the preview draws it there (the picture zoom,
    /// the frame, the tilt and the canvas zoom): the hidden-part, spotlight, shape and screen-find handles use it.
    func sourceToCanvas(atOutput outUs: Int64) -> Looks.SourceToCanvas {
        Looks.sourceToCanvas(project: project, cursor: cursor, atOutput: outUs)
    }

    /// The moments marked while it recorded (`recording.json` settings.markers), at source microseconds.
    private(set) var recordingMarkers: [(us: Int64, label: String)] = []

    /// Every marker, the recording's and the edit's own (`markers` in edit.json), in source order: the marks lane, the
    /// step titles and the chapters read both, as `markersOf` does.
    var markers: [(us: Int64, label: String, id: String?)] {
        let recorded = recordingMarkers.map { (us: $0.us, label: $0.label, id: Optional<String>.none) }
        let edited = (project.markers ?? []).map { (us: $0.atUs, label: $0.label, id: Optional($0.id)) }
        return edited.isEmpty ? recorded : (recorded + edited).sorted { $0.us < $1.us }
    }

    /// Reads the markers the recorder wrote into the recording's manifest; a plain movie has none.
    nonisolated static func readMarkers(video: String) -> [(us: Int64, label: String)] {
        let manifest = URL(fileURLWithPath: video).deletingLastPathComponent().appendingPathComponent("recording.json")
        guard let data = try? Data(contentsOf: manifest),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = (root["settings"] as? [String: Any])?["markers"] as? [[String: Any]] else { return [] }
        return list.compactMap { row in
            guard let ms = (row["atMs"] as? NSNumber)?.doubleValue, let label = row["label"] as? String else { return nil }
            return (Int64(ms * 1000), label)
        }
    }

    /// The part to export, in output microseconds (I and O at the playhead); not saved, so the edit stays whole.
    var partInUs: Int64?
    var partOutUs: Int64?
    /// The range dragged on the frames lane (output microseconds); its popover offers what to do with it.
    var timelineRange: TimelineRange?

    /// The marked part, the missing end being the edit's start or end; nil when no mark is set or it is empty.
    var exportPart: (fromUs: Int64, toUs: Int64)? {
        guard partInUs != nil || partOutUs != nil else { return nil }
        let from = min(partInUs ?? 0, durationUs), to = min(partOutUs ?? durationUs, durationUs)
        return to - from >= TimelineMap.minimumClipUs ? (from, to) : nil
    }

    func markIn() {
        partInUs = clock.outUs
        if let out = partOutUs, out <= clock.outUs { partOutUs = nil }
        show("The part starts at \(formatClock(clock.outUs, tenths: true)); O sets its end.", error: false)
    }

    func markOut() {
        partOutUs = clock.outUs
        if let start = partInUs, start >= clock.outUs { partInUs = nil }
        show("The part ends at \(formatClock(clock.outUs, tenths: true)); the export writes only the part.", error: false)
    }

    func clearPart() {
        partInUs = nil
        partOutUs = nil
    }

    /// ⇧⌫: cuts the part between I and O out of the edit and puts the playhead where it was.
    func cutPart() {
        guard let part = exportPart else {
            show("Set a part with I and O first; ⇧⌫ cuts what plays between them.", error: false)
            return
        }
        let op = EditOp.RangeAction(from: EditOpDiff.seconds(part.fromUs), to: EditOpDiff.seconds(part.toUs), action: "cut")
        edit([.range(op)], then: { [weak self] _, _ in
            guard let self else { return }
            self.clearPart()
            self.seek(part.fromUs)
            self.show("Cut \(formatClock(part.toUs - part.fromUs, tenths: true)); ⌘Z puts it back.", error: false)
        }, failed: { [weak self] reason in
            self?.show("Nothing was cut: \(reason)", error: false)
        })
    }

    /// Keeps only what plays between I and O.
    func keepPart() {
        guard let part = exportPart else {
            show("Set a part with I and O first.", error: false)
            return
        }
        let op = EditOp.RangeAction(from: EditOpDiff.seconds(part.fromUs), to: EditOpDiff.seconds(part.toUs), action: "keep")
        edit([.range(op)]) { [weak self] _, _ in
            self?.clearPart()
            self?.seek(0)
        }
    }

    /// A 3 s spotlight from the playhead: on the pointer when the recording has a cursor track, else in the middle.
    func addSpotlight(atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        addRedaction(rect: CGRect(x: 0.4, y: 0.4, width: 0.2, height: 0.2), style: .spotlight, follow: cursor != nil,
                     atOutput: outUs, durationUs: durationUs, lane: lane)
    }

    /// Hides a part of the picture (the middle, or a rectangle drawn on the preview, 0...1 of the source) for 3 s from
    /// the playhead; the Hide tab then moves and sizes it.
    func addRedaction(rect: CGRect = CGRect(x: 0.35, y: 0.42, width: 0.3, height: 0.16), style: EditProject.RedactionStyle = .blur,
                      follow: Bool = false, atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        let start = TimelineMap.sourceTime(atOutput: outUs ?? clock.outUs, in: project)
        let from = EditOpDiff.seconds(start), to = EditOpDiff.seconds(start + durationUs)
        let op: EditOp = style == .spotlight
            ? .spotlight(EditOp.Spotlight(from: from, to: to, rect: EditOp.Rect(rect), follow: follow ? true : nil, lane: lane))
            : .redact(EditOp.Redact(from: from, to: to, rect: EditOp.Rect(rect), style: style, follow: follow ? true : nil, lane: lane))
        edit([op]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.redactions ?? []).map(\.id) }) else { return }
            self.selectedRedaction = id
            self.tab = .hide
        }
    }

    func updateRedaction(_ id: String, _ change: (inout EditProject.Redaction) -> Void) {
        self.change { project in
            guard var list = project.redactions, let index = list.firstIndex(where: { $0.id == id }) else { return }
            change(&list[index])
            project.redactions = list
        }
    }

    func deleteRedaction(_ id: String) {
        if selectedRedaction == id { selectedRedaction = nil }
        edit([.unredact(EditOp.Unredact(id: id))])
    }

    func updateZoom(_ id: String, _ change: (inout EditProject.Zoom) -> Void) {
        self.change { project in
            guard let index = project.zooms.firstIndex(where: { $0.id == id }) else { return }
            change(&project.zooms[index])
        }
    }

    /// Every zoom on zoom `id`'s target takes its level. A canvas zoom scales the whole framed export and a picture zoom
    /// the movie inside it, so one level means another view on each, and one never sets the other.
    func applyScaleToAll(of id: String) {
        guard let source = project.zooms.first(where: { $0.id == id }) else { return }
        change { project in
            for index in project.zooms.indices where Self.sameTarget(project.zooms[index], source) {
                project.zooms[index].scale = source.scale
            }
        }
    }

    /// Both zooms are canvas zooms, or both zoom inside the picture (nil is the picture).
    static func sameTarget(_ a: EditProject.Zoom, _ b: EditProject.Zoom) -> Bool {
        (a.target ?? .picture) == (b.target ?? .picture)
    }

    /// A zoom moved or resized in time (a drag, ⌥← and ⌥→); the service keeps it clear of its neighbours.
    func moveZoom(_ id: String, startUs: Int64, endUs: Int64) {
        continuous("zoom-time:\(id)", [.retime(EditOp.Retime(id: id, from: EditOpDiff.seconds(startUs), to: EditOpDiff.seconds(endUs)))])
    }

    /// On by default: a dragged zoom, hidden part, text or clip edge snaps to the playhead, the clip edges, the
    /// markers and the other items' edges within `snapPoints`. View → Snap While Dragging turns it off.
    static let snapKey = "recorder.timeline.snap"
    /// On by default: the trackpad taps once each time a dragged edge lands on a target. View → Tap When Snapping.
    static let snapHapticKey = "recorder.timeline.snapHaptic"
    static let snapPoints = 7.0

    /// Where the last drag snapped, in source microseconds, for the guide line; nil while nothing snaps.
    var snapGuideUs: Int64?

    /// Every source time a drag can snap to, but the dragged item's own edges.
    private func snapTargets(excluding id: String?) -> [Int64] {
        var targets = [TimelineMap.sourceTime(atOutput: clock.outUs, in: project)]
        targets += project.clips.filter { $0.id != id }.flatMap { [$0.fromUs, $0.toUs] }
        targets += markers.map(\.us)
        targets += project.zooms.filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.redactions ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.texts ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.shapes ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        return targets
    }

    /// A dragged edge at `us` (source), moved onto a target close enough on screen; the guide shows where.
    /// ⌘ held during the drag places the edge freely, as in Final Cut and Keynote.
    func snapped(_ us: Int64, excluding id: String?) -> Int64 {
        guard UserDefaults.standard.object(forKey: Self.snapKey) as? Bool ?? true,
              !NSEvent.modifierFlags.contains(.command) else {
            snapGuideUs = nil
            return us
        }
        let pointsPerSecond = pointsPerSecond > 0 ? pointsPerSecond : fittedPointsPerSecond
        let tolerance = Int64(Self.snapPoints / max(1, pointsPerSecond) * 1_000_000)
        let target = TimelineMap.snap(us, to: snapTargets(excluding: id), toleranceUs: tolerance)
        if let target, target != snapGuideUs, UserDefaults.standard.object(forKey: Self.snapHapticKey) as? Bool ?? true {
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
        snapGuideUs = target
        return target ?? us
    }

    /// A dragged item from `start` to `end` (source), moved so the edge nearer a target lands on it.
    func snappedMove(start: Int64, end: Int64, excluding id: String?) -> Int64 {
        let movedStart = snapped(start, excluding: id)
        if movedStart != start { return movedStart - start }
        let movedEnd = snapped(end, excluding: id)
        return movedEnd - end
    }

    func endSnap() {
        snapGuideUs = nil
    }

    /// A clip edge dragged (source microseconds); the service holds it inside the movie and a frame long.
    func trimClip(_ id: String, fromUs: Int64? = nil, toUs: Int64? = nil) {
        continuous("clip-edge:\(id)", [.trim(EditOp.Trim(clip: id, from: fromUs.map(EditOpDiff.seconds), to: toUs.map(EditOpDiff.seconds)))])
    }

    func setSpeed(_ id: String, _ speed: Double) {
        edit([.clipSpeed(EditOp.ClipSpeed(clip: id, factor: speed))])
    }

    /// The movie's sound tracks (a recording with the system sound and the microphone has two).
    private(set) var audioTrackCount = 0 {
        didSet { updateSoundRows() }
    }

    private func loadAudioTrackCount(_ video: URL) {
        Task { [weak self] in
            let count = (try? await AVURLAsset(url: video).loadTracks(withMediaType: .audio).count) ?? 0
            guard let self, self.project.source.video == video.path else { return }
            self.audioTrackCount = count
            if count > 0, !self.session.isOnline { self.readSourceAudioFacts() }
        }
    }

    /// The movie track's nominal frame rate, which sets the export's rate and so its H.264 size budget
    /// (`EditRenderer.plannedOutput`); nil while it loads, which guesses 60.
    private(set) var sourceNominalFps: Double?

    private func loadNominalFps(_ asset: AVURLAsset) {
        Task { [weak self] in
            guard let track = try? await asset.loadTracks(withMediaType: .video).first,
                  let rate = try? await track.load(.nominalFrameRate) else { return }
            self?.sourceNominalFps = Double(rate)
        }
    }

    func setTrackMuted(_ index: Int, _ muted: Bool) {
        setAudio { audio in
            audio.mutedTracks.removeAll { $0 == index }
            if muted { audio.mutedTracks.append(index) }
            audio.mutedTracks.sort()
        }
    }

    func setAudio(_ change: (inout EditProject.AudioSettings) -> Void) {
        self.change { change(&$0.audio) }
    }

    /// The looks (frame and clicks): drawn per frame from the project, except the canvas shape and the click sound,
    /// which make the movie again (needsNewMovie).
    func setLooks(_ change: (inout EditProject) -> Void) {
        self.change(change)
    }

    /// The frame on a picture: the file must decode as an image, or the frame keeps its background.
    func setBackgroundImage(_ url: URL) {
        guard CIImage(contentsOf: url) != nil else {
            show("\(url.lastPathComponent) is not a picture this Mac can read.", error: true)
            return
        }
        setLooks { project in
            var frame = project.frame ?? EditProject.Frame()
            frame.background.kind = .image
            frame.background.image = url.path
            project.frame = frame
        }
    }

    func useDesktopPicture() {
        guard let screen = NSScreen.main, let url = NSWorkspace.shared.desktopImageURL(for: screen) else {
            show("The desktop picture is not available.", error: true)
            return
        }
        // A dynamic desktop can be a folder; its first picture stands in for it.
        var isFolder: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder), isFolder.boolValue {
            let pictures = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? []
            guard let first = pictures.sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                .first(where: { ["heic", "jpg", "jpeg", "png"].contains($0.pathExtension.lowercased()) }) else {
                show("The desktop picture is a folder without pictures.", error: true)
                return
            }
            setBackgroundImage(first)
            return
        }
        setBackgroundImage(url)
    }

    /// A sound file under the movie, looped to its length.
    func chooseMusic() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.canChooseDirectories = false
        panel.message = "Music to play under the movie"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setAudio { audio in
            var music = audio.music ?? EditProject.Music(file: url.path)
            music.file = url.path
            audio.music = music
        }
    }

    func setMusic(_ change: (inout EditProject.Music) -> Void) {
        setAudio { audio in
            guard var music = audio.music else { return }
            change(&music)
            audio.music = music
        }
    }

    func chooseBackgroundImage() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.canChooseDirectories = false
        panel.message = "A picture for the frame's background"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setBackgroundImage(url)
    }

    /// The drawn cursor's settings; a project without them starts from the defaults.
    func setCursor(_ change: (inout EditProject.Cursor) -> Void) {
        setLooks { project in
            var cursor = project.cursor ?? EditProject.Cursor()
            change(&cursor)
            project.cursor = cursor
        }
    }

    /// ⌥⌘S: the frame at the playhead at the export's full size, every look drawn, as a PNG (a thumbnail, a README
    /// picture). The same frame `movie.poster()` and `--still --full` write.
    func saveFrame() {
        let at = clock.outUs
        let panel = NSSavePanel()
        panel.title = "Save Frame as Picture"
        panel.allowedContentTypes = [.png]
        panel.nameFieldStringValue = "\(EditExporter.defaultName(for: project))-\(formatClock(at).replacingOccurrences(of: ":", with: "."))-poster.png"
        panel.directoryURL = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let snapshot = project
        Task { [weak self] in
            guard let self else { return }
            do {
                let image = try await stillFrame(project: snapshot, atOutput: at, zoom: self.zoom, maxHeight: snapshot.export.maxHeight,
                                                 size: snapshot.export.size)
                guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                    throw NSError(domain: "recorder", code: 70, userInfo: [NSLocalizedDescriptionKey: "the frame could not be encoded"])
                }
                try png.write(to: url)
                HubPerf.log("recorder.frame: \(url.path) \(image.width)×\(image.height)")
                self.show("Saved \(url.lastPathComponent) (\(image.width) × \(image.height)).", error: false)
                NSWorkspace.shared.activateFileViewerSelecting([url])
            } catch {
                self.show("The frame could not be saved: \(error.localizedDescription)", error: true)
            }
        }
    }

    /// A save panel for the export's file, starting at the current one; the choice goes into `export.output`.
    func chooseExportFile() {
        let format = project.export.format ?? .mp4
        let current = EditExporter.outputURL(for: project, format: format)
        let panel = NSSavePanel()
        panel.title = "Export to"
        panel.nameFieldStringValue = current.lastPathComponent
        panel.directoryURL = current.deletingLastPathComponent()
        panel.allowedContentTypes = [UTType(filenameExtension: format.rawValue) ?? .movie]
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setExport { $0.output = url.path }
        HubPerf.log("recorder.export: output set to \(url.path)")
    }

    func setExport(_ change: (inout EditProject.ExportSettings) -> Void) {
        self.change { change(&$0.export) }
    }

    /// One zoom on every click of the cursor track (the `autoZoom` op): clicks closer than 3 s share a zoom, which
    /// starts 0.6 s before its first click and holds 1.6 s after its last; it replaces only an earlier auto zoom's
    /// zooms (origin "auto"), so the user's zooms stay.
    func autoZoom() {
        let clicks = cursor?.clicks.count ?? 0
        edit([.autoZoom(EditOp.AutoZoom())], then: { [weak self] before, after in
            let had = Set(before.zooms.map(\.id))
            let added = after.zooms.filter { !had.contains($0.id) }.count
            self?.show("Added \(Plural.count(added, "zoom")) from \(Plural.count(clicks, "click")).", error: false)
        }, failed: { [weak self] reason in
            self?.show(reason, error: false)
        })
    }

    // MARK: - Movie

    func rebuild() {
        renderTask?.cancel()
        let id = UUID()
        renderID = id
        renderedPreview = nil
        let project = project
        let asset = asset
        let zoom = zoom
        let keep = clock.outUs
        let facts = sourceAudioFacts
        renderTask = Task { [weak self] in
            let span = HubPerf.begin("recorder.editor.render", "\(project.clips.count) clips")
            do {
                // The preview renders at most 1440 pixels high: a 4K source costs a quarter of the work per frame.
                let rendered = try await EditRenderer.render(project: project, asset: asset, zoom: zoom, maxHeight: 1440,
                                                             audioFacts: facts) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        guard let self, self.renderID == id, let item = self.renderedPreview else { return }
                        self.reportRenderWarnings(item.warnings)
                    }
                }
                await EditRenderer.drawSDRIfHDR(rendered.videoComposition, source: asset)
                span.end()
                guard !Task.isCancelled, let self else { return }
                self.renderedPreview = rendered
                self.reportRenderWarnings(rendered.warnings)
                self.frameUs = rendered.frameUs
                let item = AVPlayerItem(asset: rendered.composition)
                item.videoComposition = rendered.videoComposition
                item.audioMix = rendered.audioMix
                self.player.replaceCurrentItem(with: item)
                self.previewProblem = nil
                self.seek(min(keep, self.durationUs))
            } catch {
                span.end()
                guard !(error is CancellationError), !Task.isCancelled, let self else { return }
                self.previewFailed(error)
            }
        }
    }

    private func reportRenderWarnings(_ warnings: [RenderWarnings.Entry]) {
        let new = warnings.filter { !renderWarnings.contains($0) }
        renderWarnings = Set(warnings)
        guard !new.isEmpty else { return }
        let change = EditChange(at: Date(), by: "Renderer", revision: project.revision,
                                lines: new.map { .init(symbol: "exclamationmark.triangle", text: $0.message) },
                                itemIDs: [], startUs: nil, touchesPicture: false, action: EditChange.warning)
        changes.append(change)
        if changes.count > 3 { changes.removeFirst(changes.count - 3) }
        scheduleBannerRemoval(change.id)
    }

    /// Reads the movie again after something wrote a new one in its place (a display switch makes a new proxy).
    func reloadMovie() {
        let video = URL(fileURLWithPath: project.source.video)
        asset = AVURLAsset(url: video)
        filmstrip.load(video: video, durationUs: project.source.durationUs)
        waveform.load(video: video)
        loadAudioTrackCount(video)
        if session.isOnline { readSourceAudioFacts() }
        loadNominalFps(asset)
        rebuild()
    }

    /// A paused player draws a changed zoom only when asked for the frame again.
    func refreshFrame() {
        guard player.rate == 0 else { return }
        player.seek(to: EditRenderer.us(clock.outUs), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    struct ApplyFailure: Error {
        let reason: String
    }

    /// Cuts every still and silent stretch with `tools recorder apply … removeIdle` (ffmpeg's freeze and silence
    /// detection run there); the file watcher brings the result in, one ⌘Z away like any agent edit.
    /// Transcribes the movie once into `<stem>.transcript.json` (the cache the REPL's transcript() reads too) and
    /// turns the captions on. The first run may ask for the AI vault key in this app.
    func transcribe() {
        guard !isTranscribing else { return }
        isTranscribing = true
        show("Transcribing the movie…", error: false)
        // `tools recorder transcribe` is movie.transcript(): it hears the tracks the export plays, on the movie's clock.
        movie("transcript", argv: ["recorder", "transcribe", store.url.path], timeout: 60 * 60) { [weak self] result, _ in
            guard let self else { return }
            self.isTranscribing = false
            if case let .failure(failure) = result {
                self.show("The transcription failed: \(failure.reason)", error: true)
                return
            }
            self.reloadTranscript()
            guard self.hasTranscript else {
                self.show("The transcription failed: no transcript was written", error: true)
                return
            }
            self.setLooks { $0.captions = $0.captions ?? EditProject.Captions() }
            self.show("Captions are on.", error: false)
        }
    }

    /// The transcript cache changed on disk. It is read once the writer rests for 0.15 s, because a file written in
    /// pieces fires an event per piece.
    func transcriptWritten() {
        transcriptReload?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.reloadTranscript() }
        transcriptReload = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    /// Draws the cached transcript as it is now: its captions, its words read again at the next pick, and the music's
    /// ducking under speech. Nothing changes when the lines are the same. The window's own Transcribe reads the file
    /// when it ends, so the events of its writes wait for that.
    func reloadTranscript() {
        guard !isTranscribing else { return }
        let before = zoom.captionLines
        let has = zoom.reloadCaptions()
        if has != hasTranscript { hasTranscript = has }
        guard zoom.captionLines != before else { return }
        lineWords = nil
        refreshFrame()
        if Self.transcriptAffectsSound(project) { rebuild() }
    }

    private(set) var isMarkingClicks = false

    /// The circles Circle Every Click made: a circle that starts within 0.1 s of a recorded click (whether the Remove
    /// button shows; the `removeClickCircles` op decides what goes).
    var clickCircles: [EditProject.Shape] {
        let clicks = (cursor?.clicks ?? []).map { Int64(($0.ms * 1000).rounded()) }
        return (project.shapes ?? []).filter { shape in
            shape.kind == .circle && clicks.contains { abs($0 - shape.startUs) <= 100_000 }
        }
    }

    /// Takes every click circle out in one undo step; other shapes stay.
    func removeClickCircles() {
        edit([.removeClickCircles(EditOp.RemoveClickCircles())]) { [weak self] before, after in
            guard let self else { return }
            let removed = (before.shapes?.count ?? 0) - (after.shapes?.count ?? 0)
            if let selected = self.selectedShape, !(after.shapes ?? []).contains(where: { $0.id == selected }) { self.selection = .none }
            self.show("Removed \(Plural.count(removed, "click circle")); ⌘Z puts them back.", error: false)
        }
    }

    /// A circle at every recorded click (the `annotateClicks` op, the REPL's annotateClicks), one ⌘Z away.
    func markClicks() {
        guard !isMarkingClicks else { return }
        isMarkingClicks = true
        edit([.annotateClicks(EditOp.AnnotateClicks())], then: { [weak self] before, after in
            guard let self else { return }
            self.isMarkingClicks = false
            let added = (after.shapes?.count ?? 0) - (before.shapes?.count ?? 0)
            self.tab = .text
            let both = after.clicks?.highlight == true
                ? " Click rings are on too (Cursor and Clicks), so each click shows two rings." : ""
            self.show(added > 0 ? "Circled \(Plural.count(added, "click")); ⌘Z takes them back.\(both)" : "Every click has its circle already.",
                      error: false)
        }, failed: { [weak self] reason in
            self?.isMarkingClicks = false
            self?.show(reason, error: true)
        })
    }

    /// Replaces a word or phrase in every caption line (the REPL's replaceWords on the service, else
    /// `tools recorder replace-words`), one ⌘Z away.
    func replaceWords(find: String, replace: String) {
        let find = find.trimmingCharacters(in: .whitespaces)
        guard !find.isEmpty else { return }
        movie("replaceWords", ["find": find, "replace": replace],
              argv: ["recorder", "replace-words", store.url.path, "--find", find, "--replace", replace]) { [weak self] result, _ in
            guard let self else { return }
            switch result {
            case let .success(value):
                let count = ((value as? [String: Any])?["replaced"] as? [Any])?.count
                self.show("“\(find)” → “\(replace)”: \(count.map { Plural.count($0, "line") + " changed" } ?? "replaced").", error: false)
            case let .failure(failure): self.show(failure.reason, error: true)
            }
        }
    }

    /// The loudness `normalize` measured at volume 1, in LUFS; nil until it ran in this window.
    var measuredLufs: Double?

    /// Sets the volume so the export reaches -16 LUFS (the `normalize` op measures the movie).
    func normalizeLoudness() {
        guard !isNormalizing else { return }
        isNormalizing = true
        show("Measuring the loudness…", error: false)
        applyOps(EditOp.json([.normalize(EditOp.Normalize())])) { [weak self] result in
            guard let self else { return }
            self.isNormalizing = false
            if case let .failure(failure) = result {
                self.show("The volume is unchanged: \(failure.reason)", error: true)
                return
            }
            let volume = Int((self.project.audio.volume * 100).rounded())
            self.show(volume >= 200 ? "The volume is at its 200 % limit; the movie is still quieter than -16 LUFS."
                                    : "The volume is \(volume) %, so the export plays at -16 LUFS. ⌘Z undoes it.", error: false)
        }
    }

    /// Cuts the still, silent parts, or with `speed` plays them that much faster (so time is seen to pass).
    /// Opinionated, so settings: how long a still, silent stretch must be (2 s), and what happens to it (cut, or
    /// played 4×, 8× or 16× faster). The Clip tab sets both.
    static let idleMinKey = "recorder.idle.minSeconds"
    static let idleSpeedKey = "recorder.idle.speed"

    func removeIdle(speed: Int? = nil) {
        guard !isRemovingIdle else { return }
        isRemovingIdle = true
        show("Looking for parts where nothing moves and nothing is heard…", error: false)
        let minSeconds = UserDefaults.standard.object(forKey: Self.idleMinKey) as? Double ?? 2
        let op = EditOp.RemoveIdle(minSeconds: minSeconds, speed: speed.map(Double.init))
        applyOps(EditOp.json([.removeIdle(op)])) { [weak self] result in
            guard let self else { return }
            self.isRemovingIdle = false
            switch result {
            case let .success(saved):
                let verb = speed.map { "Sped up the still, silent parts \($0)×, saving" } ?? "Removed"
                self.show(saved > 0 ? "\(verb) \(formatClock(saved, tenths: true)) of still, silent parts; ⌘Z brings them back."
                                    : "No still, silent part of \(Int(minSeconds)) s or more was found.", error: false)
            case let .failure(failure): self.show("Nothing was cut: \(failure.reason)", error: true)
            }
        }
    }

    // MARK: - Export

    /// The window's MP4 export while it runs; a GIF or WebM runs in `tools` and cannot be stopped from here.
    private var exportTask: Task<Void, Never>?
    private var exportCancelled = false
    var canCancelExport: Bool { exportTask != nil }

    func cancelExport() {
        exportCancelled = true
    }

    /// Where an export renders: an MP4 here (fast, with progress and Cancel), unless the sound is cleaned, which only
    /// `tools recorder export` does (`withDenoisedSource` in src/recorder/lib/edit.ts); a GIF or WebM always there.
    enum ExportRoute: Equatable {
        case window
        case tools(EditProject.ExportFormat)
    }

    nonisolated static func exportRoute(_ project: EditProject) -> ExportRoute {
        let format = project.export.format ?? .mp4
        return format != .mp4 || project.audio.denoise != nil ? .tools(format) : .window
    }

    /// What the window's MP4 export renders: the edit, or for a marked part a trimmed copy (the edit itself stays
    /// whole). R4 9 intro and end cards: a part is a clip of the movie, without the cards around it, as `exportAs` in
    /// src/recorder/lib/edit.ts makes it for the CLI, the REPL and the window's other formats. TimelineMap.part keeps
    /// the cards, as partOf does there, so they go here; a part that keeps no clip exports the whole edit.
    nonisolated static func exportedProject(_ project: EditProject, part: (fromUs: Int64, toUs: Int64)?) -> EditProject {
        guard let part, var trimmed = TimelineMap.part(project, fromOut: part.fromUs, toOut: part.toUs) else { return project }
        trimmed.cards = nil
        return trimmed
    }

    func export() {
        guard exportProgress == nil, !exportWaiting else { return }
        exportWaiting = true
        afterGesturesSaved { [weak self] saved in
            guard let self else { return }
            self.exportWaiting = false
            if saved { self.exportSavedProject() }
        }
    }

    private func exportSavedProject() {
        let project = project
        if case let .tools(format) = Self.exportRoute(project) {
            exportThroughTools(format)
            return
        }
        let part = exportPart
        let rendered = Self.exportedProject(project, part: part)
        let facts = sourceAudioFacts
        // A part takes its own `-part-<from>-<to>` name, so it never lands on the whole edit's file name.
        let url = EditExporter.outputURL(for: project, part: part)
        // The revision the export renders, for the export ledger; nil while the edit has no file yet.
        let editFile = store.url
        let revision: Int? = FileManager.default.fileExists(atPath: editFile.path) ? project.revision : nil
        exportProgress = 0
        exportCancelled = false
        exportTask = Task { [weak self] in
            defer { self?.exportTask = nil }
            do {
                let result = try await EditExporter.export(project: rendered, to: url, audioFacts: facts,
                                                           isCancelled: { self?.exportCancelled ?? true }) { progress in
                    self?.exportProgress = progress
                }
                HubPerf.log("recorder.export: \(result.url.path) \(ByteFormat.file(result.bytes)) in \(String(format: "%.1f", result.seconds)) s")
                // Copy Movie and a drag hand out only an export of the edit as it is now; a part is never the movie.
                if part == nil {
                    let folder = editFile.deletingLastPathComponent()
                    let exported = result.url
                    // Off the main thread: the ledger's lock waits while a CLI export records its own entry.
                    do { try await Task.detached { try ExportLedger.record(exported, revision: revision, in: folder) }.value } catch {
                        HubPerf.log("recorder.export: the export ledger was not written: \(error.localizedDescription)")
                    }
                }
                // Busy until the ledger is written: from here to the task's end nothing waits, so a second export
                // cannot start while this task still owns `exportTask` and its deferred cleanup clears it.
                self?.exportProgress = nil
                self?.showExport("Exported \(result.url.lastPathComponent) (\(ByteFormat.file(result.bytes)), \(String(format: "%.1f", result.seconds)) s).",
                                 warnings: result.warnings)
                self?.finishExport(result.url, part: part)
                self?.reveal(result.url)
            } catch is CancellationError {
                self?.exportProgress = nil
                HubPerf.log("recorder.export cancelled: \(url.path)")
                self?.show("Export cancelled; no file was written.", error: false)
            } catch {
                self?.exportProgress = nil
                HubPerf.log("recorder.export failed: \(error.localizedDescription)")
                self?.show(error.localizedDescription, error: true)
            }
        }
    }

    /// After the window's export: the subtitle file and the markers as chapters, by `tools recorder finish` (the same
    /// step the CLI and the REPL run); an export through `tools recorder export` (a GIF, a WebM, an MP4 with cleaned
    /// sound) gets it from that command itself.
    private func finishExport(_ movie: URL, part: (fromUs: Int64, toUs: Int64)?) {
        guard project.export.subtitles != nil || (project.export.chapters != false && !markers.isEmpty) else { return }
        var argv = ["recorder", "finish", store.url.path, movie.path]
        if let part {
            argv += ["--from", String(format: "%.3f", Double(part.fromUs) / 1_000_000), "--to", String(format: "%.3f", Double(part.toUs) / 1_000_000)]
        }
        ToolsRunner.run(argv) { [weak self] status, stdout, stderr in
            let warning = stderr.split(separator: "\n").last.map(String.init)
            HubPerf.log("recorder.export: finish exit \(status) \(stdout.split(separator: "\n").last.map(String.init) ?? "")")
            if status != 0 || warning != nil {
                self?.show("Exported, but: \(warning ?? "exit \(status)")", error: true)
            }
        }
    }

    /// One finding of `tools recorder check` (the same check as the REPL's movie.check()).
    struct EditIssue: Decodable, Equatable, Identifiable {
        let severity: String
        let item: String
        let message: String
        let fix: String?
        /// Source seconds.
        let at: Double?
        let target: Target?
        let action: Action?
        /// The action's ops as JSON for `tools recorder apply`, kept from the check's answer as it came.
        var actionOps: String?
        var id: String { item + message }
        var mustFix: Bool { severity == "fix" }

        enum CodingKeys: String, CodingKey {
            case severity, item, message, fix, at, target, action
        }

        struct Action: Decodable, Equatable {
            let label: String
        }

        struct Target: Decodable, Equatable {
            let list: String
            let id: String
        }

        /// The editor's selection for the item it names.
        var selection: EditorSelection? {
            guard let target else { return nil }
            switch target.list {
            case "zooms": return .zoom(target.id)
            case "redactions": return .redaction(target.id)
            case "texts": return .text(target.id)
            case "shapes": return .shape(target.id)
            default: return nil
            }
        }
    }

    /// Removes the item an issue names (one undo step), as its fix does in the REPL.
    /// Runs every fix the check offers in one save and one undo step (`tools recorder fix`, the REPL's movie.fix()).
    func fixAll() {
        movie("fix", argv: ["recorder", "fix", store.url.path]) { [weak self] result, stdout in
            guard let self else { return }
            switch result {
            case let .success(value):
                // The answer counts what it fixed, a fix that made a new issue and its fix included.
                let fixed = ((value as? [String: Any])?["fixed"] as? [Any])?.count
                    ?? stdout.split(separator: "\n").last.flatMap { line in
                        (try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])?["fixed"] as? [Any]
                    }?.count
                self.show(Self.fixAllNotice(fixed: fixed), error: false)
            case let .failure(failure): self.show("Fix All did not work: \(failure.reason)", error: true)
            }
        }
    }

    /// What Fix All says: the count it fixed, or that no fix changed the edit (nothing was saved, so ⌘Z has nothing).
    nonisolated static func fixAllNotice(fixed: Int?) -> String {
        switch fixed {
        case 0?: "Nothing to fix: no fix the check offers changes the edit."
        case let count?: "Fixed \(Plural.count(count, "thing")). ⌘Z undoes them all."
        case nil: "Fixed. ⌘Z undoes it."
        }
    }

    /// What an issue's action says once it ran: done, or that the edit stayed the same (no new undo step).
    nonisolated static func actionNotice(label: String, changed: Bool) -> String {
        changed ? "\(label): done. ⌘Z undoes it." : "\(label) changed nothing."
    }

    /// Runs the edit ops the check gave an issue (`tools recorder apply`, the REPL's fix), then takes the saved edit,
    /// so ⌘Z undoes it as one step.
    func runAction(_ issue: EditIssue) {
        guard let ops = issue.actionOps, let label = issue.action?.label else { return }
        let revision = project.revision
        applyOps(ops) { [weak self] result in
            guard let self else { return }
            if case let .failure(failure) = result {
                self.show("\(label) did not work: \(failure.reason)", error: true)
                return
            }
            if let selection = issue.selection { self.selection = selection }
            self.show(Self.actionNotice(label: label, changed: self.project.revision != revision), error: false)
        }
    }

    func remove(_ issue: EditIssue) {
        guard let selection = issue.selection else { return }
        self.selection = selection
        deleteSelection()
    }

    nonisolated private struct CheckAnswer: Decodable {
        let ok: Bool
        let issues: [EditIssue]
    }

    /// What the Export tab lists before an export, for the edit as saved at `checkedRevision`.
    private(set) var issues: [EditIssue] = []
    private var checkedRevision: Int?
    /// The revision the shown issues belong to, once the check answered (a snapshot waits for it).
    private(set) var issuesRevision: Int?

    /// Runs the check once per saved revision; the Export tab calls it after the edit has rested for a moment.
    func refreshIssues() {
        let revision = project.revision
        guard checkedRevision != revision else { return }
        checkedRevision = revision
        movie("check", argv: ["recorder", "check", store.url.path], timeout: 60) { [weak self] result, stdout in
            guard let self, self.project.revision == revision else { return }
            let data: Data? = switch result {
            case let .success(value?) where JSONSerialization.isValidJSONObject(value): try? JSONSerialization.data(withJSONObject: value)
            case .success: stdout.split(separator: "\n").last.flatMap { $0.data(using: .utf8) }
            case .failure: nil
            }
            guard let data, let issues = Self.issues(fromCheck: data) else {
                if case let .failure(failure) = result { HubPerf.log("recorder.check failed: \(failure.reason)") }
                self.checkedRevision = nil
                return
            }
            self.issues = issues
            self.issuesRevision = revision
        }
    }

    /// The issues of a `tools recorder check` answer. Each action's ops go back to `tools recorder apply` as they
    /// came, so they are kept as raw JSON beside the decoded issue.
    nonisolated static func issues(fromCheck data: Data) -> [EditIssue]? {
        guard let answer = try? JSONDecoder().decode(CheckAnswer.self, from: data) else { return nil }
        let raw = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["issues"] as? [[String: Any]]
        return answer.issues.enumerated().map { index, issue in
            var issue = issue
            let entry = raw.flatMap { index < $0.count ? $0[index] : nil }
            if let ops = (entry?["action"] as? [String: Any])?["ops"],
               let opsData = try? JSONSerialization.data(withJSONObject: ops, options: [.sortedKeys]) {
                issue.actionOps = String(data: opsData, encoding: .utf8)
            }
            return issue
        }
    }

    static let revealAfterExportKey = "recorder.export.revealInFinder"

    /// Off by default: an export puts its file on the clipboard (to paste into a chat or a mail) only when asked.
    static let copyAfterExportKey = "recorder.export.copyToClipboard"

    private func reveal(_ url: URL) {
        if UserDefaults.standard.object(forKey: Self.copyAfterExportKey) as? Bool ?? false {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.writeObjects([url as NSURL])
            HubPerf.log("recorder.export: copied \(url.lastPathComponent) to the clipboard")
        }
        let reveal = UserDefaults.standard.object(forKey: Self.revealAfterExportKey) as? Bool ?? true
        if reveal { NSWorkspace.shared.activateFileViewerSelecting([url]) }
    }

    /// A GIF, a WebM or an MP4 with cleaned sound: the CLI renders with this same renderer (from the cleaned copy of
    /// the movie when noise reduction is on) and converts with ffmpeg, then prints `{ ok, path }`.
    private func exportThroughTools(_ format: EditProject.ExportFormat) {
        exportProgress = 0
        show(format == .mp4 ? "Exporting an MP4 with the cleaned sound…" : "Exporting a \(format.title)…", error: false)
        var argv = ["recorder", "export", store.url.path, "--format", format.rawValue, "--json"]
        var params: [String: Any] = ["format": format.rawValue]
        if let part = exportPart {
            argv += ["--from", String(format: "%.3f", Double(part.fromUs) / 1_000_000), "--to", String(format: "%.3f", Double(part.toUs) / 1_000_000)]
            params["from"] = EditOpDiff.seconds(part.fromUs)
            params["to"] = EditOpDiff.seconds(part.toUs)
        }
        movie("export", params, argv: argv, timeout: 60 * 60) { [weak self] result, stdout in
            guard let self else { return }
            self.exportProgress = nil
            let answer: [String: Any]? = switch result {
            case let .success(value?): value as? [String: Any]
            default: (stdout.split(separator: "\n").last.flatMap { $0.data(using: .utf8) })
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            }
            guard let path = answer?["path"] as? String else {
                let reason: String = if case let .failure(failure) = result { failure.reason } else { (answer?["error"] as? String) ?? "no movie was written" }
                self.show("The \(format.title) export failed: \(reason)", error: true)
                return
            }
            let bytes = (answer?["bytes"] as? NSNumber)?.int64Value ?? 0
            HubPerf.log("recorder.export: \(path) \(ByteFormat.file(bytes)) as \(format.rawValue)")
            self.showExport("Exported \(URL(fileURLWithPath: path).lastPathComponent) (\(ByteFormat.file(bytes))).",
                            warnings: answer?["warnings"] as? [String] ?? [])
            self.reveal(URL(fileURLWithPath: path))
        }
    }

    private func showExport(_ text: String, warnings: [String]) {
        show(([text] + warnings).joined(separator: "\n"), error: !warnings.isEmpty)
    }

    func show(_ text: String, error: Bool) {
        notice = text
        noticeIsError = error
    }

    func close() {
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
    }
}

// MARK: - Timeline rows

extension EditorModel {
    private func updateLayerRows() {
        rowClips = TimelineMap.placed(project)
        layerRows = EditorLayerRow.rows(in: project, clips: rowClips)
        layerRowIDs = layerRows.map(\.id)
        layersByID = Dictionary(uniqueKeysWithValues: layerRows.map { ($0.id, $0) })
        if case let .layer(id) = selection, layersByID[id] == nil { selection = .none }
    }

    var inspectedLayer: EditorLayerRow? {
        guard tab == .style else { return nil }
        if case let .layer(id) = selection { return layersByID[id] }
        return project.layers?.media.isEmpty == false ? layerRows.first : nil
    }

    func selectLayer(_ id: String) {
        guard layersByID[id] != nil else { return }
        selection = .layer(id)
        tab = .style
    }

    /// Refreshing discovery can remove a replacement as well as introduce one.
    func adoptSourceAudioFacts(_ facts: EditProject.AudioFacts, for video: String) {
        guard project.source.video == video, project.audio.lanes == nil, sourceAudioFacts != facts else { return }
        let inputsChanged = (sourceAudioFacts?.mixedFrom ?? []) != facts.mixedFrom
        sourceAudioFacts = facts
        updateSoundRows()
        if inputsChanged { rebuild() }
    }

    private func readSourceAudioFacts() {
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
                    wave = Waveform()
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

    /// Reads the movie again and builds the preview anew (the Try Again button).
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
