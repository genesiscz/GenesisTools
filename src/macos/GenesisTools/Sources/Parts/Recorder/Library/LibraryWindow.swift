import AppKit
import SwiftUI

/// Every recording in the library, newest first, as a grid of cards: a click opens the editor, the context menu
/// reveals, exports or moves the recording to the Trash. The list is read on a background queue and again when the
/// library folder changes, so a new recording appears without a refresh.
@MainActor
@Observable
final class LibraryModel {
    private(set) var items: [RecorderMenu.Recent] = []
    private(set) var thumbnails: [URL: NSImage] = [:]
    /// Frames across each movie for the hover scrub, read the first time the pointer rests on its card.
    private(set) var scrubFrames: [URL: [NSImage]] = [:]
    @ObservationIgnored private var scrubbing: Set<URL> = []
    /// Opinionated, so a setting: moving the pointer over a card plays through its movie (on by default).
    static let hoverScrubKey = "recorder.library.hoverScrub"
    static let scrubFrameCount = 12
    private(set) var loaded = false
    var filter = "" {
        didSet { searchSpoken() }
    }
    /// What was said or marked that matches the filter, the first hit per recording, from `tools recorder search`
    /// (cached transcripts with their fixes, and marker labels).
    private(set) var spoken: [URL: SpokenHit] = [:]
    /// The recordings whose title the same search matched (its `title` rows: case and accents folded), so the filter
    /// shows what `tools recorder search` finds; they get no "said at" line.
    private(set) var titleHits: Set<URL> = []
    /// The spoken search is running (the empty state waits for it); `searchFailed` is its last error.
    private(set) var searching = false
    private(set) var searchFailed: String?
    /// The last recording moved to the Trash (where it was, where it went), for Put Back. It is the menu bar's too: a
    /// recording trashed from a Recent row shows here as well.
    @ObservationIgnored var trash = RecordingActions.trash
    var trashed: RecordingTrash.Entry? { trash.last }
    /// The last failure.
    private(set) var failure: String?
    /// The last quick action's short notice ("Copied a GIF…"), shown in a pill that fades.
    private(set) var notice: String?
    @ObservationIgnored private var spokenSearch: DispatchWorkItem?
    @ObservationIgnored let commands = RecorderCommands()

    struct SpokenHit: Equatable {
        var at: Double
        var text: String
        var marker: Bool
        /// The other moments of the same recording that match, after this first one; and when they are.
        var more: [Double] = []
    }
    /// The card the keyboard is on (arrows move it, Return opens it, ⌘⌫ moves it to the Trash).
    var selected: URL?
    @ObservationIgnored private var watch: DirectoryWatcher?
    @ObservationIgnored private var reading = false
    /// A change came while the list was read: read it once more when that read lands, so no change is dropped.
    @ObservationIgnored private var again = false
    /// The folders the list reads (the library and the meetings); a test passes its own.
    @ObservationIgnored var folders: [URL] = RecorderMenu.recordingFolders
    /// The live entries, whose start and end turn a card's Recording badge on and off.
    @ObservationIgnored var liveFolder: URL = RecorderMenu.libraryFolder.deletingLastPathComponent().appendingPathComponent("live", isDirectory: true)

    static let thumbnailSize = NSSize(width: 248, height: 155)

    var visible: [RecorderMenu.Recent] {
        let query = filter.trimmingCharacters(in: .whitespaces)
        return query.isEmpty ? items : items.filter {
            Self.matches(title: $0.title, folderName: $0.folder.lastPathComponent, query: query,
                         spokenHit: spoken[$0.folder] != nil, titleHit: titleHits.contains($0.folder))
        }
    }

    /// Whether a card shows for `query`: its title with case and accents folded (as the search folds them, so
    /// "prihlaseni" finds "Ukázka přihlášení" before the search answers and for a query too short to search), the
    /// search's own title or spoken hit, or its folder name.
    nonisolated static func matches(title: String, folderName: String, query: String, spokenHit: Bool, titleHit: Bool) -> Bool {
        if spokenHit || titleHit { return true }
        let folded: (String) -> String = { $0.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil) }
        let wanted = folded(query)
        return folded(title).contains(wanted) || folded(folderName).contains(wanted)
    }

    /// From three letters on, 300 ms after the last key: one service search, with the CLI as fallback.
    private func searchSpoken() {
        spokenSearch?.cancel()
        let query = filter.trimmingCharacters(in: .whitespaces)
        guard query.count >= 3 else {
            if !spoken.isEmpty { spoken = [:] }
            if !titleHits.isEmpty { titleHits = [] }
            searching = false
            searchFailed = nil
            return
        }
        searching = true
        let work = DispatchWorkItem { [weak self] in
            let span = HubPerf.begin("recorder.library.search", query)
            guard let self else { span.end(); return }
            self.commands.run("movies.search", params: ["text": query], argv: ["recorder", "search", query, "--json"], json: true) { [weak self] result in
                span.end()
                guard let self, self.filter.trimmingCharacters(in: .whitespaces) == query else { return }
                self.searching = false
                guard case let .success(value) = result, let rows = value as? [[String: Any]] else {
                    let reason: String
                    if case let .failure(error) = result { reason = error.reason }
                    else { reason = "the search answer is not an array" }
                    HubPerf.log("recorder.library.search failed: \(reason)")
                    self.searchFailed = reason
                    return
                }
                self.searchFailed = nil
                var hits: [URL: SpokenHit] = [:]
                var titles: Set<URL> = []
                for row in rows {
                    guard let kind = row["kind"] as? String, let folder = row["folder"] as? String else { continue }
                    let url = URL(fileURLWithPath: folder)
                    if kind == "title" {
                        titles.insert(url)
                        continue
                    }
                    guard let text = row["text"] as? String else { continue }
                    let at = (row["at"] as? NSNumber)?.doubleValue ?? 0
                    if hits[url] == nil {
                        hits[url] = SpokenHit(at: at, text: text, marker: kind == "marker")
                    } else {
                        hits[url]?.more.append(at)
                    }
                }
                HubPerf.log("recorder.library.search \"\(query)\": \(hits.count) recordings by what was said or marked")
                self.spoken = hits
                self.titleHits = titles
            }
        }
        spokenSearch = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: work)
    }

    func load() {
        guard !reading else {
            again = true
            return
        }
        reading = true
        let folders = folders
        DispatchQueue.global(qos: .userInitiated).async {
            let span = HubPerf.begin("recorder.library.read", folders.map(\.path).joined(separator: ", "))
            let list = RecorderMenu.readRecents(folders)
            span.end()
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.reading = false
                    self.loaded = true
                    let available = Set(list.compactMap(\.thumbnail))
                    self.thumbnails = self.thumbnails.filter { available.contains($0.key) }
                    self.scrubFrames = self.scrubFrames.filter { available.contains($0.key) }
                    self.items = list
                    if self.again {
                        self.again = false
                        self.load()
                    }
                }
            }
        }
    }

    @ObservationIgnored private var thumbnailReads: Set<URL> = []

    /// Cards request images only when the lazy grid makes them visible. Counts cap decoded image memory.
    func loadThumbnail(_ item: RecorderMenu.Recent) {
        guard let url = item.thumbnail, thumbnails[url] == nil, thumbnailReads.insert(url).inserted else { return }
        let middle = (item.durationMs ?? 0) / 2000
        DispatchQueue.global(qos: .userInitiated).async {
            let image = RecorderMenu.thumbnail(url, size: Self.thumbnailSize, radius: 8, atSeconds: middle)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.thumbnailReads.remove(url)
                    guard self.items.contains(where: { $0.thumbnail == url }), let image else { return }
                    self.thumbnails[url] = image
                    while self.thumbnails.count > 32, let old = self.thumbnails.keys.first(where: { $0 != url }) {
                        self.thumbnails.removeValue(forKey: old)
                    }
                }
            }
        }
    }

    /// Reads the list again when anything it shows changes, as the menu bar's Recent list does: a recording folder that
    /// appears or goes, its recording.json (a stop, a rename), its movies, edit and comments, and the live entries.
    func startWatching() {
        guard watch == nil else { return }
        let roots = folders.map(\.standardizedFileURL.path)
        let live = liveFolder.standardizedFileURL.path
        watch = DirectoryWatcher(paths: roots + [live], latency: 0.25) { path in
            Self.reloads(path: path, roots: roots, live: live)
        } onChange: { [weak self] _ in
            MainActor.assumeIsolated { self?.load() }
        }
    }

    func stopWatching() {
        watch?.stop()
        watch = nil
    }

    /// The files of a recording folder the list reads; the rest (frames, OCR, a meeting's notes) leave it as it was.
    nonisolated static let listedFiles: Set<String> = Set(["recording.json", "edit.json", "comments.jsonl", "camera.mov"] + RecordingMovie.names)

    /// Whether a changed `path` changes the list: a folder in a root, one of the `listedFiles` directly in such a
    /// folder, or a live entry.
    nonisolated static func reloads(path: String, roots: [String], live: String) -> Bool {
        let path = URL(fileURLWithPath: path).standardizedFileURL.path
        if path == live || path.hasPrefix(live + "/") { return true }
        for root in roots where path.hasPrefix(root + "/") {
            let parts = path.dropFirst(root.count).split(separator: "/")
            if parts.count == 1 { return !parts[0].hasPrefix(".") }
            return parts.count == 2 && listedFiles.contains(String(parts[1]))
        }
        return false
    }

    /// Reads `scrubFrameCount` frames spread over the movie, once, on a background queue.
    func loadScrub(_ item: RecorderMenu.Recent) {
        guard item.hasMovie, let movie = item.thumbnail, scrubFrames[movie] == nil, !scrubbing.contains(movie) else { return }
        scrubbing.insert(movie)
        let seconds = max(0.1, (item.durationMs ?? 0) / 1000)
        DispatchQueue.global(qos: .userInitiated).async {
            let span = HubPerf.begin("recorder.library.scrub", movie.lastPathComponent)
            let frames = RecorderMenu.frames(movie, size: Self.thumbnailSize, radius: 8,
                                             at: (0..<Self.scrubFrameCount).map { seconds * (Double($0) + 0.5) / Double(Self.scrubFrameCount) })
            span.end()
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.scrubbing.remove(movie)
                    guard self.items.contains(where: { $0.thumbnail == movie }) else { return }
                    self.scrubFrames[movie] = frames
                    while self.scrubFrames.count > 8, let old = self.scrubFrames.keys.first(where: { $0 != movie }) {
                        self.scrubFrames.removeValue(forKey: old)
                    }
                }
            }
        }
    }

    func rename(_ item: RecorderMenu.Recent) {
        RecordingActions.run(.rename, item) { [weak self] in self?.handle($0) }
    }

    /// What a quick action did: a notice that fades, a failure strip, or the Put Back strip after a move to the Trash.
    func handle(_ outcome: RecordingActions.Outcome) {
        switch outcome {
        case let .working(text), let .notice(text):
            notice = text
        case let .failed(text):
            failure = text
        case let .trashed(from, _):
            if selected == from { selected = nil }
            load()
        case .renamed:
            load()
        }
    }

    func dismissFailure() { failure = nil }
    func dismissNotice() { notice = nil }
    func dismissTrashed() { trash.dismiss() }

    /// Moves the keyboard selection by `delta` cards through the visible list, in the order the sections show it.
    func moveSelection(_ delta: Int) {
        let list = sections.flatMap(\.items)
        guard !list.isEmpty else { return }
        let index = selected.flatMap { folder in list.firstIndex { $0.folder == folder } }
        let next = index.map { min(max(0, $0 + delta), list.count - 1) } ?? 0
        selected = list[next].folder
    }

    var selectedItem: RecorderMenu.Recent? { selected.flatMap { folder in visible.first { $0.folder == folder } } }

    /// The visible recordings by day: Today, Yesterday, then Earlier, each newest first.
    var sections: [(title: String, items: [RecorderMenu.Recent])] {
        let calendar = Calendar.current
        var today: [RecorderMenu.Recent] = [], yesterday: [RecorderMenu.Recent] = [], earlier: [RecorderMenu.Recent] = []
        for item in visible {
            if calendar.isDateInToday(item.started) {
                today.append(item)
            } else if calendar.isDateInYesterday(item.started) {
                yesterday.append(item)
            } else {
                earlier.append(item)
            }
        }
        return [("Today", today), ("Yesterday", yesterday), ("Earlier", earlier)].filter { !$0.1.isEmpty }
    }

    /// As Finder does: no question, the Trash is the undo; the strip under the header puts it back (⌘Z too).
    func moveToTrash(_ item: RecorderMenu.Recent) {
        RecordingActions.run(.trash, item) { [weak self] in self?.handle($0) }
    }

    /// Moves `shown`, the trashed recording the strip names, back to its folder. A recording trashed after the strip
    /// was drawn stays in the Trash for its own strip; `shown` nil puts back the last one.
    func putBack(_ shown: RecordingTrash.Entry? = nil) {
        guard let trashed = shown ?? trashed else { return }
        do {
            if try trash.putBack(trashed) != nil {
                selected = trashed.from
            } else if let now = trash.last {
                HubPerf.log("recorder.library: put back \(trashed.from.path) skipped: \(now.from.path) was trashed after the strip showed")
                failure = "“\(trashed.title)” was not put back: “\(now.title)” went to the Trash after it. Put Back now restores “\(now.title)”."
            }
        } catch {
            HubPerf.log("recorder.library: put back \(trashed.from.path) failed: \(error.localizedDescription)")
            failure = RecordingTrash.failureMessage(trashed, error)
        }
        load()
    }
}

struct LibraryView: View {
    @Bindable var model: LibraryModel
    @AppStorage(LibraryModel.hoverScrubKey) private var hoverScrub = true
    @FocusState private var searchFocused: Bool
    // Top-aligned, so a card with a search hit under its title keeps its picture in line with the others.
    private let columns = [GridItem(.adaptive(minimum: 248, maximum: 320), spacing: 18, alignment: .top)]

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                // The window's title already says "Recordings"; the row carries the count and the filter.
                Text(verbatim: model.filter.trimmingCharacters(in: .whitespaces).isEmpty
                     ? Plural.count(model.items.count, "recording")
                     : "\(model.visible.count) of \(Plural.count(model.items.count, "recording"))")
                    .font(.system(size: 12.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                Spacer()
                GhostButton("Record", symbol: "record.circle", tooltip: "Record the screen (the recorder's menu has more ways)",
                            identifier: "recorder.library.record") { RecorderMenu.shared.startRecording(sound: .saved) }
                HStack(spacing: 4) {
                    Image(systemName: "magnifyingglass").foregroundStyle(RecorderPalette.dim).font(.system(size: 12))
                    TextField("Search titles, speech and markers", text: $model.filter)
                        .textFieldStyle(.plain)
                        .focused($searchFocused)
                        .onExitCommand { model.filter = "" }
                        .accessibilityIdentifier("recorder.library.filter")
                        .background {
                            // ⌘F puts the keyboard in the search field, as in Finder and Photos.
                            Button("Find") { searchFocused = true }
                                .keyboardShortcut("f", modifiers: .command)
                                .opacity(0).frame(width: 0, height: 0)
                                .accessibilityHidden(true)
                        }
                    if model.searching {
                        ProgressView().controlSize(.small).accessibilityLabel("Searching what was said")
                    } else if !model.filter.isEmpty {
                        IconButton(systemName: "xmark.circle.fill", tooltip: "Clear the search (Esc)", size: 12) { model.filter = "" }
                    }
                }
                // A fixed height, so the clear button or the spinner never grows the header and moves the grid.
                .frame(height: 18)
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 7).fill(Color.white.opacity(0.06)))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.white.opacity(0.12)))
                .frame(width: 260)

                IconButton(systemName: "folder", tooltip: "Open the recordings folder in Finder", size: 13) {
                    PathOpener.finder(RecorderMenu.libraryFolder.path)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 12)
            Divider().overlay(RecorderPalette.hairline)
            if let failed = model.searchFailed {
                InfoStrip("The search of what was said failed: \(failed). Titles still match.", tone: .warning)
                    .padding(.horizontal, 20).padding(.top, 8)
            }
            if let failure = model.failure {
                InfoStrip(failure, tone: .warning, dismiss: { model.dismissFailure() })
                    .padding(.horizontal, 20).padding(.top, 8)
            }
            if let notice = model.notice {
                NoticePill(text: notice, isError: false, dismiss: { model.dismissNotice() })
                    .padding(.top, 8)
                    .id(notice)
            }
            if let trashed = model.trashed {
                InfoStrip("Moved “\(trashed.title)” to the Trash. Click here or press ⌘Z to put it back.", tone: .info,
                          symbol: "arrow.uturn.backward", action: { model.putBack(trashed) }, actionTooltip: "Put it back where it was",
                          dismiss: { model.dismissTrashed() })
                    .padding(.horizontal, 20).padding(.top, 8)
                    .background {
                        Button("Put Back") { model.putBack(trashed) }
                            .keyboardShortcut("z", modifiers: .command)
                            .opacity(0).frame(width: 0, height: 0)
                            .accessibilityHidden(true)
                    }
            }
            if model.loaded && model.visible.isEmpty {
                VStack(spacing: 10) {
                    EmptyState(symbol: model.searching ? "magnifyingglass" : "film.stack",
                               text: model.items.isEmpty ? "No recordings yet"
                                   : (model.searching ? "Searching what was said…" : "No recording matches “\(model.filter)”"),
                               detail: model.items.isEmpty ? "A recording shows here as soon as it stops." : nil)
                        .fixedSize(horizontal: false, vertical: true)
                    if model.items.isEmpty {
                        GhostButton("Record the Screen", symbol: "record.circle", tooltip: "Start a recording of the screen",
                                    identifier: "recorder.library.recordEmpty") { RecorderMenu.shared.startRecording(sound: .saved) }
                    }
                    if !model.items.isEmpty && !model.searching {
                        GhostButton("Clear Search", symbol: "xmark.circle", tooltip: "Show every recording again",
                                    identifier: "recorder.library.clearSearch") { model.filter = "" }
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                GeometryReader { geometry in
                // Cards per row, for ↑ and ↓: the grid's adaptive columns at 248 pt with 18 pt gaps inside 20 pt padding.
                let perRow = max(1, Int((geometry.size.width - 40 + 18) / (248 + 18)))
                ScrollViewReader { reader in
                ScrollView {
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 18) {
                        ForEach(model.sections, id: \.title) { section in
                            Section {
                                ForEach(section.items, id: \.folder) { item in
                                    LibraryCard(item: item, spoken: model.spoken[item.folder], thumbnail: item.thumbnail.flatMap { model.thumbnails[$0] },
                                                frames: hoverScrub ? item.thumbnail.flatMap { model.scrubFrames[$0] } : nil,
                                                wantFrames: hoverScrub ? { model.loadScrub(item) } : nil,
                                                selected: model.selected == item.folder) {
                                        // A search hit opens at the moment it found.
                                        RecorderMenu.open(item, atSourceSeconds: model.spoken[item.folder]?.at)
                                    } select: {
                                        model.selected = item.folder
                                    } report: { model.handle($0) }
                                    .onAppear { model.loadThumbnail(item) }
                                    .id(item.folder)
                                }
                            } header: {
                                HStack(spacing: 6) {
                                    Text(section.title).font(.system(size: 13, weight: .semibold))
                                    Text(verbatim: "\(section.items.count)").font(.system(size: 12).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                                }
                                .padding(.top, 4)
                                // One heading, "Today, 21 recordings", not two ("Today" and "21").
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel("\(section.title), \(Plural.count(section.items.count, "recording"))")
                                .accessibilityAddTraits(.isHeader)
                            }
                        }
                    }
                    .padding(20)
                }
                .focusable()
                .focusEffectDisabled()
                .onKeyPress(.leftArrow) { model.moveSelection(-1); return .handled }
                .onKeyPress(.rightArrow) { model.moveSelection(1); return .handled }
                .onKeyPress(.upArrow) { model.moveSelection(-perRow); return .handled }
                .onKeyPress(.downArrow) { model.moveSelection(perRow); return .handled }
                .onKeyPress(.return) {
                    guard let item = model.selectedItem else { return .ignored }
                    RecorderMenu.open(item, atSourceSeconds: model.spoken[item.folder]?.at)
                    return .handled
                }
                .onKeyPress(.delete, phases: .down) { press in
                    guard press.modifiers.contains(.command), let item = model.selectedItem else { return .ignored }
                    model.moveToTrash(item)
                    return .handled
                }
                .onChange(of: model.selected) { _, folder in
                    if let folder { withAnimation(.easeOut(duration: 0.15)) { reader.scrollTo(folder) } }
                }
                }
                }
            }
        }
        .background(RecorderPalette.window)
        .preferredColorScheme(.dark)
    }
}

struct LibraryCard: View {
    /// What VoiceOver reads for a card: the title, the length and the edit state, or why it did not record; with a
    /// search, the moment that matched, as the card shows it under the title.
    static func accessibilityLabel(_ item: RecorderMenu.Recent, spoken: LibraryModel.SpokenHit?) -> String {
        if item.recording { return "\(item.title), recording now" }
        if let failure = item.failure { return "\(item.title), did not record: \(failure)" }
        var label = "\(item.title), \(item.durationMs.map { formatClock(Int64($0 * 1000)) } ?? "no length"), "
            + (item.edited ? "edited" : "not edited")
        if let spoken {
            label += ", \(spoken.marker ? "marker" : "said") at \(formatClock(Int64(spoken.at * 1_000_000))): \(spoken.text)"
            if !spoken.more.isEmpty { label += ", \(Plural.count(spoken.more.count, "more match", "more matches"))" }
        }
        return label
    }

    let item: RecorderMenu.Recent
    /// What matched the search in what was said or marked, shown under the title.
    let spoken: LibraryModel.SpokenHit?
    let thumbnail: NSImage?
    /// The hover scrub's frames (nil until read, or with the setting off) and the call that reads them.
    let frames: [NSImage]?
    let wantFrames: (() -> Void)?
    /// The keyboard's card: a ring in the accent colour.
    let selected: Bool
    let open: () -> Void
    /// A click selects (⌘⌫ then trashes it, Return opens it); a double-click opens, as in Finder and Photos.
    let select: () -> Void
    /// A quick action's outcome (RecordingActions.swift), for the library's notice and strips.
    let report: (RecordingActions.Outcome) -> Void
    @State private var scrubAt: Double?
    @State private var cardWidth: CGFloat = 248

    var body: some View {
        // Live only under the pointer: a library of 100 cards keeps no 100 responders at rest.
        LiveButton(tooltip: "Click to select, double-click to open in the editor", pressable: true, action: select) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .bottomTrailing) {
                    Group {
                        if let frames, !frames.isEmpty, let at = scrubAt {
                            Image(nsImage: frames[min(frames.count - 1, Int(at * Double(frames.count)))])
                                .resizable().aspectRatio(contentMode: .fill)
                        } else if let thumbnail {
                            Image(nsImage: thumbnail).resizable().aspectRatio(contentMode: .fill)
                        } else {
                            RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.white.opacity(0.06))
                                .overlay(Image(systemName: item.failure == nil ? "video" : "exclamationmark.triangle")
                                    .font(.system(size: 22)).foregroundStyle(RecorderPalette.dim))
                        }
                    }
                    .frame(height: 155)
                    .frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay {
                        if selected {
                            RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Color.accentColor, lineWidth: 3)
                        }
                    }
                    .overlay(alignment: .bottom) {
                        if frames != nil, let at = scrubAt {
                            GeometryReader { geometry in
                                Capsule().fill(Color.white.opacity(0.85))
                                    .frame(width: max(4, geometry.size.width * at), height: 3)
                            }
                            .frame(height: 3)
                            .padding(.horizontal, 6).padding(.bottom, 4)
                            .allowsHitTesting(false)
                        }
                    }
                    .onContinuousHover { phase in
                        guard let wantFrames else { return }
                        switch phase {
                        case .active(let point):
                            wantFrames()
                            scrubAt = min(max(0, point.x / max(1, cardWidth)), 0.999)
                        case .ended:
                            scrubAt = nil
                        }
                    }
                    .background(GeometryReader { geometry in
                        Color.clear.onAppear { cardWidth = geometry.size.width }
                            .onChange(of: geometry.size.width) { _, width in cardWidth = width }
                    })
                    if let ms = item.durationMs {
                        Text(verbatim: formatClock(Int64(ms * 1000), tenths: false))
                            .font(.system(size: 11, weight: .semibold).monospacedDigit())
                            .padding(.horizontal, 6).padding(.vertical, 2)
                            .background(Capsule().fill(Color.black.opacity(0.7)))
                            .padding(6)
                    }
                }
                Text(item.title).font(.system(size: 13, weight: .semibold)).lineLimit(1)
                if let spoken {
                    HStack(spacing: 4) {
                        Image(systemName: spoken.marker ? "flag.fill" : "quote.bubble")
                        Text(verbatim: "\(formatClock(Int64(spoken.at * 1_000_000))) \(spoken.text)").lineLimit(2)
                        if !spoken.more.isEmpty {
                            Text(verbatim: "+\(spoken.more.count)")
                                .font(.system(size: 10.5, weight: .semibold).monospacedDigit())
                                .padding(.horizontal, 5).padding(.vertical, 1)
                                .background(Capsule().fill(Color.white.opacity(0.1)))
                                .instantTooltip("Also at " + spoken.more.prefix(8).map { formatClock(Int64($0 * 1_000_000)) }.joined(separator: ", ")
                                                + (spoken.more.count > 8 ? " and \(spoken.more.count - 8) more" : ""))
                        }
                    }
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .accessibilityLabel("\(spoken.marker ? "Marker" : "Said") at \(formatClock(Int64(spoken.at * 1_000_000))): \(spoken.text)")
                    .instantTooltip("Opens at \(formatClock(Int64(spoken.at * 1_000_000)))")
                }
                HStack(spacing: 6) {
                    LiveAgo(date: item.started, style: .brief)
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    if item.edited { Badge("Edited", tooltip: "This recording has an edit (edit.json)") }
                    if item.openComments > 0 {
                        Badge(Plural.count(item.openComments, "comment"),
                              tooltip: "Review comments not resolved yet; right-click → Open at First Comment")
                    }
                    if item.recording {
                        Badge("Recording", color: .red, look: .tone, tooltip: "Still recording; it opens once it stops")
                    } else if let failure = item.failure {
                        Badge("Failed", color: .orange, look: .tone, tooltip: "Did not record: \(failure)")
                    } else if !item.hasMovie {
                        Badge("Frames", tooltip: "Frames only: the editor makes a movie of them first")
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(Self.accessibilityLabel(item, spoken: spoken))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityAction(named: "Open in Editor", open)
        .simultaneousGesture(TapGesture(count: 2).onEnded { open() })
        // Drag the movie into a chat, a mail or an issue: the export of the edit as it is now, or the recording itself
        // when it has no edit. A drag cannot wait for an export, so a changed edit gives nothing and says why.
        .onDrag {
            switch RecordingMovie.shareable(in: item.folder) {
            case let .file(movie):
                return NSItemProvider(contentsOf: movie) ?? NSItemProvider()
            case .stale:
                report(.failed("“\(item.title)” changed after its last export, so there is no movie of the edit to drag. Copy Movie exports it first."))
                return NSItemProvider()
            case .none:
                return NSItemProvider()
            case .unreadable:
                report(.failed("“\(item.title)” has an edit.json that could not be read, so no export can be shown to match the edit."))
                return NSItemProvider()
            }
        }
        .contextMenu { RecordingActionsMenu(item: item, report: report) }
        .contentShape(Rectangle())
        .liveRow()
    }

}


@MainActor
final class LibraryWindow: NSObject, NSWindowDelegate {
    static let shared = LibraryWindow()
    private var window: NSWindow?
    let model = LibraryModel()

    func show(focus: Bool) {
        EditorMenu.install()
        let window = window ?? Self.makeWindow(model: model, size: NSSize(width: 1100, height: 720))
        window.delegate = self
        self.window = window
        model.load()
        model.startWatching()
        if focus {
            NSApp.setActivationPolicy(DockTile.policy(for: .window))
            NSApp.activate(ignoringOtherApps: true)
            window.makeKeyAndOrderFront(nil)
        } else {
            window.orderBack(nil)
        }
    }

    static func makeWindow(model: LibraryModel, size: NSSize) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = "Recordings"
        window.minSize = NSSize(width: 620, height: 420)
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(white: 0.105, alpha: 1)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: LibraryView(model: model))
        window.setFrameAutosaveName("GenesisToolsRecorderLibrary")
        window.center()
        return window
    }

    func windowWillClose(_ notification: Notification) {
        model.stopWatching()
        RecorderActivation.windowClosed(notification.object as? NSWindow)
    }
}

/// The recorder face's activation when one of its titled windows (the library, an editor) closes.
@MainActor
enum RecorderActivation {
    /// Back to a menu bar app when no other titled window stays open, and out of the front: the face stayed the front
    /// app with no window, so the next keys went nowhere (review 2026-11-06). `deactivate`, not `hide`: hiding would
    /// take the camera bubble and the notes off the screen too.
    static func windowClosed(_ closing: NSWindow?) {
        guard !NSApp.windows.contains(where: { $0 !== closing && $0.isVisible && $0.styleMask.contains(.titled) }) else { return }
        NSApp.setActivationPolicy(.accessory)
        DockTile.giveBack()
        if NSApp.isActive {
            HubPerf.log("recorder: the last window closed; the front goes back to the app before")
            NSApp.deactivate()
        }
    }
}
