import AppKit
import GenesisKitEditing
import SwiftUI

/// A matching OCR line where the proxy movie shows it: fractions of the movie's picture from its top left, the same
/// space a hidden part uses (find-screen maps the frame through the proxy's letterbox).
struct ScreenBox: Decodable, Equatable {
    let text: String
    /// The line's consecutive visible run; TypeScript builds the extended hide and mark ops.
    var untilSec: Double? = nil
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

/// One moment where a text was on the screen, as `tools recorder find-screen --json` prints it
/// (src/recorder/lib/screen-search.ts `ScreenHit`).
struct ScreenHit: Decodable, Equatable, Identifiable {
    /// Seconds on the recording's clock: the proxy movie's source time.
    let sec: Double
    /// Until when that frame shows: its display's next frame.
    let untilSec: Double
    let displayId: Int?
    /// The frame file; nil for a movie recording, whose text find-screen reads off the movie itself.
    let file: String?
    /// The frame's OCR lines that hold the text.
    let lines: [String]
    /// The movie shows this display then; a hit on another display is listed but not what plays.
    let shown: Bool
    /// The matching lines over the movie; empty when the movie does not show the frame.
    let boxes: [ScreenBox]
    /// What the hit can become, as the TypeScript side names it (src/recorder/lib/screen-ops.ts): the window sends
    /// these ops as they are and builds none itself.
    let ops: ScreenHitOps

    /// A moment, not a frame: the plan can show one frame twice, and find-screen answers a hit per showing. The
    /// showings of one file never overlap, so its file and time are unique and keep a row's identity across searches.
    /// A movie's hit has no file and one hit per read frame, so its time alone is unique.
    var id: String { "\(file ?? "movie")@\(sourceUs)" }
    var sourceUs: Int64 { Int64((sec * 1_000_000).rounded()) }
    var untilUs: Int64 { Int64((untilSec * 1_000_000).rounded()) }

    /// Where the hit first plays in the edit: the first kept moment of the time its frame shows, so a hit whose start
    /// is cut still plays from where the rest of it shows; nil only when all of it is cut.
    func playsOut(in project: EditProject) -> Int64? {
        untilUs > sourceUs
            ? TimelineMap.shown(fromUs: sourceUs, toUs: untilUs, in: project)?.startOut
            : TimelineMap.outputTime(ofSource: sourceUs, in: project)
    }
}

/// The edit ops of a screen hit: `hide[i]` blurs `boxes[i]` and `mark[i]` draws a box round it while the frame shows,
/// `cut` removes the frame's time; all empty when the movie does not show the frame.
struct ScreenHitOps: Decodable, Equatable {
    let hide: [EditOp]
    let mark: [EditOp]
    let cut: [EditOp]
}

/// The Find tab: the text a frames recording or a meeting read off its screens (OCR), or a movie recording's screen
/// text read with Vision as findText and the Hide tab read it, searched by
/// `tools recorder find-screen`, the same door as the CLI and the REPL's `findOnScreen`. A click on a moment moves the
/// playhead there.
extension EditorModel {
    /// The movie's own folder: a meeting's, a library recording's, or any folder that a movie lies in.
    var recordingFolder: URL { URL(fileURLWithPath: project.source.video).deletingLastPathComponent() }

    /// What find-screen reads: the folder of a recording, and of any other movie the movie itself.
    nonisolated static func searched(recordingFolder: URL, movie: URL) -> String {
        FileManager.default.fileExists(atPath: recordingFolder.appendingPathComponent("recording.json").path) ? recordingFolder.path : movie.path
    }

    /// The sentence for a recording that kept no screen text; the tab shows it at once, and a refused search says it too.
    nonisolated static let noScreenText = "There is nothing to read here: the movie is not in its place, and no frames of its recording were kept."

    /// Whether the recording has screen text to search: a frames recording or a meeting lists its frames in
    /// recording.json, and a movie recording (no frames) has its `movie`, which find-screen reads with Vision, as it
    /// reads a movie with no recording.json. Nil when recording.json cannot be read as JSON, so the
    /// search box stays and the door answers.
    nonisolated static func hasScreenText(recordingFolder: URL, movie: URL) -> Bool? {
        guard let data = try? Data(contentsOf: recordingFolder.appendingPathComponent("recording.json")) else { return FileManager.default.fileExists(atPath: movie.path) }
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        if let frames = root["frames"] as? [Any], !frames.isEmpty { return true }
        return FileManager.default.fileExists(atPath: movie.path)
    }

    /// Reads `hasScreenText` once, off the main thread (a meeting's recording.json lists every frame).
    func learnScreenText() async {
        guard screenTextKnown == nil else { return }
        let folder = recordingFolder
        let movie = URL(fileURLWithPath: project.source.video)
        let known = await Task.detached(priority: .userInitiated) { Self.hasScreenText(recordingFolder: folder, movie: movie) }.value
        screenTextKnown = known ?? true
    }

    /// Searches the screen text; an older answer that arrives after a newer search is dropped.
    func findOnScreen(_ query: String) {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        screenSearchRevision += 1
        let revision = screenSearchRevision
        guard !text.isEmpty else {
            screenHits = nil
            screenSearchFailure = nil
            isSearchingScreen = false
            screenReads[.search] = nil
            selectedScreenHit = nil
            return
        }
        isSearchingScreen = true
        let target = Self.searched(recordingFolder: recordingFolder, movie: URL(fileURLWithPath: project.source.video))
        // A movie's first search reads its screen once with Vision, which can take minutes; later ones read the cache.
        readScreen(for: .search) { step in
            ask("findOnScreen", ["text": text], recording: target,
                argv: ["recorder", "find-screen", target, text, "--json"], timeout: 1800, onProgress: step) { [weak self] result in
                guard let self, revision == self.screenSearchRevision else { return }
                let wasStopped = self.endScreenRead(for: .search)
                self.isSearchingScreen = false
                self.selectedScreenHit = nil
                switch result {
                case let .success(data):
                    guard let hits = try? HubPerf.measure("recorder.screenFind.decode", "\(data.count) bytes", { try JSONDecoder().decode([ScreenHit].self, from: data) }) else {
                        self.screenHits = nil
                        self.screenSearchFailure = "The search answered something this window does not read."
                        return
                    }
                    self.screenSearchFailure = nil
                    self.screenHits = hits
                case let .failure(failure):
                    self.screenHits = nil
                    self.screenSearchFailure = wasStopped ? nil : Self.screenSearchProblem(stderr: failure.reason, status: 1)
                }
            }
        }
    }

    /// The failure in words: a movie without a recording has no screen text, anything else is the door's own line.
    nonisolated static func screenSearchProblem(stderr: String, status: Int32) -> String {
        // A movie without recording.json, and a movie recording, which keeps no frames: neither has text to search.
        if stderr.contains("has no recording.json") || stderr.contains("has no screen text") {
            return noScreenText
        }
        return "The search did not run: \(stderr.split(separator: "\n").last.map(String.init) ?? "exit \(status)")"
    }

    /// Hides the text of a hit (all its boxes, or the one at `box`) as hidden parts over that frame's time.
    func hideScreenText(_ hit: ScreenHit, box: Int? = nil) {
        applyScreenOps(hit, ops: picked(hit.ops.hide, box), box: box, done: "Hid", undo: "brings it back", failed: "was not hidden")
    }

    /// Draws a box round the text of a hit (all its boxes, or the one at `box`) over that frame's time.
    func markScreenText(_ hit: ScreenHit, box: Int? = nil) {
        applyScreenOps(hit, ops: picked(hit.ops.mark, box), box: box, done: "Marked", undo: "takes it away", failed: "was not marked")
    }

    /// Cuts the time the hit's frame shows.
    func cutScreenMoment(_ hit: ScreenHit) {
        guard !hit.ops.cut.isEmpty else { return }
        let from = hit.playsOut(in: project).map { formatClock($0, tenths: true) } ?? "a cut part"
        let span = String(format: "%.1f s", hit.untilSec - hit.sec)
        applyOps(Self.json(hit.ops.cut)) { [weak self] result in
            switch result {
            case .success: self?.show("Cut the \(span) from \(from) that showed the text. ⌘Z brings it back.", error: false)
            case let .failure(failure): self?.show("The moment was not cut: \(failure.reason)", error: true)
            }
        }
    }

    /// `ops` (one per box), or only box `box`'s.
    private func picked(_ ops: [EditOp], _ box: Int?) -> [EditOp] {
        guard let box else { return ops }
        return ops.indices.contains(box) ? [ops[box]] : []
    }

    /// Sends the ops of a hit's boxes in one `apply`, so one undo step, and says what it did to which lines.
    private func applyScreenOps(_ hit: ScreenHit, ops: [EditOp], box: Int?, done: String, undo: String, failed: String) {
        guard !ops.isEmpty else { return }
        let lines = box.map { hit.boxes.indices.contains($0) ? [hit.boxes[$0]] : [] } ?? hit.boxes
        let name = lines.count == 1 ? "“\(lines[0].text)”" : Plural.count(lines.count, "line")
        applyOps(Self.json(ops)) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                let from = hit.playsOut(in: self.project).map { formatClock($0, tenths: true) } ?? "a cut part"
                self.show("\(done) \(name) from \(from) while that frame shows. ⌘Z \(undo).", error: false)
            case let .failure(failure):
                self.show("\(name) \(failed): \(failure.reason)", error: true)
            }
        }
    }

    private nonisolated static func json(_ ops: [EditOp]) -> String {
        (try? JSONSerialization.data(withJSONObject: EditOp.objects(ops), options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
    }

    /// Moves the playhead to a moment; a moment that was cut says so.
    func goToScreenHit(_ index: Int) {
        guard let hits = screenHits, hits.indices.contains(index) else { return }
        selectedScreenHit = index
        guard let out = hits[index].playsOut(in: project) else {
            show("That moment was cut from the edit.", error: false)
            return
        }
        player.pause()
        seek(out)
    }
}

/// The Find tab's content.
struct ScreenFindInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenFindInspector")
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Find on screen").font(RecorderSkin.title)
                Text("Text that was on the screen while it recorded. A click on a moment goes there.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ScreenFindBox(model: model)
            if model.screenTextKnown != false { ScreenFindResults(model: model) }
        }
    }
}

/// The search field, or why there is nothing to search.
struct ScreenFindBox: View {
    @Bindable var model: EditorModel
    @State private var pending: Task<Void, Never>?

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenFindBox")
        Group {
            if model.screenTextKnown == false {
                // No movie and no frames: no search box that can only ever answer "nothing".
                Label {
                    Text(verbatim: EditorModel.noScreenText).fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "text.viewfinder").foregroundStyle(RecorderPalette.dim)
                }
                .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("recorder.find.noText")
            } else {
                searchBox
            }
        }
        .task { await model.learnScreenText() }
        // Searches as you type, once the typing rests: each search is one tools process. Opening the tab again keeps
        // the last answer instead of searching again.
        .onChange(of: model.screenQuery) { _, query in
            pending?.cancel()
            pending = Task {
                try? await Task.sleep(for: .milliseconds(350))
                guard !Task.isCancelled else { return }
                model.findOnScreen(query)
            }
        }
        .onDisappear { pending?.cancel() }
    }

    private var searchBox: some View {
            HStack(spacing: 6) {
                // An AppKit field: an agent's accessibility write reaches the query and searches, as typing does.
                PageField("A name, an error, a link…", text: $model.screenQuery, identifier: "recorder.find.query",
                          focusOnAppear: true, onCancel: { model.screenQuery = "" }) {
                    model.goToScreenHit(0)
                }
                if !model.screenQuery.isEmpty {
                    IconButton(systemName: "xmark.circle.fill", tooltip: "Clear the search (Esc)", size: 11) { model.screenQuery = "" }
                }
            }
    }

}

extension EditorModel {
    /// A search runs or has answered; before the first one the page only says what to type.
    var hasScreenAnswer: Bool { isSearchingScreen || screenSearchFailure != nil || screenHits != nil }
}

/// The moments that show the text, and what can be done with the chosen one.
struct ScreenFindResults: View {
    @Bindable var model: EditorModel
    @Environment(\.toolListPlace) private var place

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenFindResults")
        if model.isSearchingScreen {
            ScreenReadRow(model: model, use: .search)
        } else if let failure = model.screenSearchFailure {
            FailureInline(message: failure, outcome: "The screen search failed", action: "Search the screen text", area: "recorder", identifier: "recorder.screen-find.failure")
        } else if let hits = model.screenHits {
            if hits.isEmpty {
                Text(verbatim: "No frame shows “\(model.screenQuery.trimmingCharacters(in: .whitespaces))”.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            } else {
                Text(verbatim: Plural.count(hits.count, "moment")).font(.system(size: 13.5, weight: .bold, design: RecorderSkin.current.letters))
                    .frame(minHeight: 22)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(hits.enumerated()), id: \.element.id) { index, hit in
                        ScreenHitRow(model: model, hit: hit, selected: model.selectedScreenHit == index)
                            .rowButton(cornerRadius: 10) { model.goToScreenHit(index) }
                            .accessibilityAction(named: "Hide the Text") { model.hideScreenText(hit) }
                            .accessibilityAction(named: "Mark the Text") { model.markScreenText(hit) }
                            .accessibilityAction(named: "Cut this moment") { model.cutScreenMoment(hit) }
                            .accessibilityAddTraits(model.selectedScreenHit == index ? .isSelected : [])
                            .accessibilityIdentifier("recorder.find.hit.\(index)")
                            .liveRow(selected: model.selectedScreenHit == index)
                        // Under its own row: below the list they would stand off the screen.
                        if model.selectedScreenHit == index { ScreenHitKeys(model: model, hit: hit) }
                    }
                }
                // On a page the words of a row stand under the title. On the desk the row itself does, as in the other lists there.
                .padding(.horizontal, place == .desk ? 0 : -9)
            }
        } else {
            Text("Type a word you saw on the screen. Accents and case do not matter.")
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// What can be done with the chosen moment.
private struct ScreenHitKeys: View {
    let model: EditorModel
    let hit: ScreenHit

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenHitKeys")
        VStack(alignment: .leading, spacing: 6) {
            if hit.boxes.isEmpty {
                Text(hit.shown ? "This frame has no line boxes to hide." : "The movie shows another display then, so there is nothing to hide.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim).fixedSize(horizontal: false, vertical: true)
            }
            // Beside each other, and below each other where the list is narrow.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { keys(fullWidth: false) }
                VStack(spacing: 6) { keys(fullWidth: true) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 9).padding(.top, 5).padding(.bottom, 10)
    }

    @ViewBuilder private func keys(fullWidth: Bool) -> some View {
        if !hit.boxes.isEmpty {
            let lines = hit.boxes.count == 1 ? "this line" : "these \(hit.boxes.count) lines"
            PageKey("Hide it", symbol: "eye.slash", tooltip: "Blur \(lines) for as long as it stands there; the picture shows a frame around it",
                    fullWidth: fullWidth, identifier: "recorder.find.hide") { model.hideScreenText(hit) }
            PageKey("Mark it", symbol: "square.dashed", tooltip: "Draw a box round \(lines) for as long as it stands there",
                    fullWidth: fullWidth, identifier: "recorder.find.mark") { model.markScreenText(hit) }
        }
        if !hit.ops.cut.isEmpty {
            PageKey("Cut it out", symbol: "scissors", tooltip: "Cut the \(NumberWords.seconds(hit.untilSec - hit.sec)) that show it from the movie",
                    fullWidth: fullWidth, identifier: "recorder.find.cut") { model.cutScreenMoment(hit) }
        }
    }
}

/// One moment as a row of the lists of the other pages: where it plays (or that it was cut), the lines that hold the text, its
/// display, and how long it stands there.
private struct ScreenHitRow: View {
    let model: EditorModel
    let hit: ScreenHit
    let selected: Bool

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenHitRow")
        let out = hit.playsOut(in: model.project)
        let letters = RecorderSkin.current.letters
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: out.map { formatClock($0, tenths: true) } ?? "cut")
                .font(.system(size: 12.5, weight: .semibold, design: letters).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                .frame(minWidth: 40, alignment: .leading)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: hit.lines.joined(separator: "\n"))
                    .font(.system(size: 13, weight: .semibold, design: letters))
                    .foregroundStyle(hit.shown ? RecorderPalette.text : RecorderPalette.dim)
                    .lineLimit(2)
                    .truncationMode(.tail)
                if let id = hit.displayId, let plan = model.displayPlan, plan.displays.count > 1 {
                    Text(verbatim: hit.shown ? plan.name(of: id) : "\(plan.name(of: id)), not shown then")
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 6)
            Text(verbatim: NumberWords.seconds(hit.untilSec - hit.sec))
                .font(.system(size: 12, weight: .semibold, design: letters).monospacedDigit()).foregroundStyle(RecorderPalette.dim).fixedSize()
        }
        .padding(.horizontal, 9).padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? RecorderSkin.current.colors.well : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}

/// The Find tab on the preview: the selected moment's matching lines, outlined where the movie shows them (through the
/// zoom and the frame) while the playhead is on that frame, each with a Hide and a Mark button.
struct ScreenBoxOverlay: View {
    let model: EditorModel
    let clock: PlayheadClock

    var body: some View {
        let _ = RenderProbe.hit("recorder.screenBoxOverlay")
        GeometryReader { geometry in
            let size = geometry.size
            let sourceUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            if let index = model.selectedScreenHit, let hits = model.screenHits, hits.indices.contains(index),
               sourceUs >= hits[index].sourceUs, sourceUs < hits[index].untilUs {
                let hit = hits[index]
                let places = model.moviePlaces(atOutput: clock.outUs)
                ZStack(alignment: .topLeading) {
                    ForEach(Array(hit.boxes.enumerated()), id: \.offset) { index, box in
                        let found = CGRect(x: box.x, y: box.y, width: box.width, height: box.height)
                        if let map = Looks.place(showing: found, in: places), case let mapped = map.rect(found).intersection(map.shown), !mapped.isNull {
                            let rect = CGRect(x: mapped.minX * size.width, y: mapped.minY * size.height,
                                              width: mapped.width * size.width, height: mapped.height * size.height)
                            RoundedRectangle(cornerRadius: 3)
                                .strokeBorder(Color.yellow, lineWidth: 1.5)
                                .background(RoundedRectangle(cornerRadius: 3).fill(Color.yellow.opacity(0.14)))
                                .frame(width: rect.width, height: rect.height)
                                .allowsHitTesting(false)
                                .offset(x: rect.minX, y: rect.minY)
                            HStack(spacing: 4) {
                                IconButton(systemName: "eye.slash", tooltip: "Hide “\(box.text)” while this frame shows", size: 11) {
                                    model.hideScreenText(hit, box: index)
                                }
                                .background(Circle().fill(Color.black.opacity(0.7)))
                                IconButton(systemName: "square.dashed", tooltip: "Draw a box round “\(box.text)” while this frame shows", size: 11) {
                                    model.markScreenText(hit, box: index)
                                }
                                .background(Circle().fill(Color.black.opacity(0.7)))
                            }
                            .offset(x: min(size.width - 48, rect.maxX + 4), y: max(0, rect.midY - 11))
                        }
                    }
                }
                .frame(width: size.width, height: size.height, alignment: .topLeading)
            }
        }
    }
}
