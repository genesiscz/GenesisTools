import SwiftUI

/// The shared tools of an editor, with the pages of the recorder on the edit that a model has open. A new tool is a file in
/// Tools/ and a row here.
@MainActor
enum RecorderTools {
    static func all(_ model: EditorModel) -> [EditorTool] {
        [CutPage.tool(model), TransitionsPage.tool(model), FramePage.tool(model), ZoomPage.tool(model), WordsPage.tool(model), CaptionsPage.tool(model), TextPage.tool(model), NotesPage.tool(model),
         PicturePage.tool(model), MarkPage.tool(model), HidePage.tool(model), ColourPage.tool(model), SoundPage.tool(model), CursorPage.tool(model), FindPage.tool(model),
         ExportPage.tool(model)]
    }

    nonisolated static let ids: [EditorToolID] = [.cut, .transitions, .frame, .zoom, .words, .captions, .text, .notes, .picture, .mark, .hide, .colour, .sound, .cursor, .find, .export]
    /// ⌘1 to ⌘9 in the order of the signs. Transitions comes and goes with the second piece, so it has no number: the others
    /// would move under the fingers.
    nonisolated static let numbered = Array(ids.filter { $0 != .transitions }.prefix(9))

    nonisolated static func key(_ id: EditorToolID) -> String? {
        switch id {
        case .find: "⌘F"
        case .export: "⌘E"
        case .transitions: nil
        default: numbered.firstIndex(of: id).map { "⌘\($0 + 1)" }
        }
    }

    /// What `--tab` and the service's `tab` take: a tool, or a tab of the classic look.
    nonisolated static func named(_ raw: String) -> EditorToolID? { ids.first { $0.rawValue == raw } ?? ClassicTab(rawValue: raw)?.tools[0] }

    nonisolated static var names: [String] {
        let tools = ids.map(\.rawValue)
        return tools + ClassicTab.allCases.map(\.rawValue).filter { !tools.contains($0) }
    }
}

extension EditorModel {
    var toolContext: ToolContext {
        ToolContext(editPath: store.url.path, chosen: ref(of: selection), clock: clock, choose: { [weak self] in self?.choose($0) }, open: { [weak self] in self?.tool = $0 })
    }

    /// Chooses an element in a list, and goes to it when it does not play now.
    func choose(_ ref: ItemRef?) {
        guard let next = ref.flatMap(EditorSelection.init) else {
            selection = .none
            return
        }
        selection = next
        if case let .join(id) = next {
            guard let join = joins.first(where: { $0.id == id }) else { return }
            // Into the middle of the transition, unless the picture shows a moment of it now.
            if abs(clock.outUs - join.atUs) > Int64(join.transition.ms) * 500 { seek(join.atUs) }
            return
        }
        if case .sound = next { return }
        let now = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        if case let .clip(id) = next {
            // Where this clip plays, not what it shows: a replay shows the same footage at another time.
            guard let piece = TimelineMap.placed(project).first(where: { $0.clip.id == id }), !(piece.outStartUs..<piece.outEndUs).contains(clock.outUs) else { return }
            seek(piece.outStartUs)
        } else if let span = selectedSpan?.1 ?? layerSpan, let whole = wholeAt(next, span),
                  !(span.start..<span.end).contains(now) || clock.outUs < whole - 10_000 {
            seek(whole)
        }
    }

    private var layerSpan: (start: Int64, end: Int64)? {
        guard case let .layer(id) = selection, let media = layersByID[id]?.media else { return nil }
        return (media.startUs, media.endUs)
    }

    /// Esc: nothing is chosen, and with nothing chosen the list of all tools comes back.
    func stepBack() {
        if pickedWords != nil {
            pickedWords = nil
            return
        }
        if selection == .none, timelineRange == nil, isCutout { tool = nil }
        (selection, timelineRange) = (.none, nil)
    }

    /// An element of the edit in the list of its tool: when it starts to play and, without a note, how long.
    func item(_ selection: EditorSelection, _ title: String, fromUs: Int64, toUs: Int64, note: String? = nil, delete: (() -> Void)? = nil) -> ToolItem {
        let spans = TimelineMap.outputSpans(fromUs: fromUs, toUs: toUs, in: project)
        return ToolItem(ref(of: selection) ?? ItemRef(kind: "", id: ""), title: title, time: spans.first.map { formatClock($0.fromUs) } ?? "cut",
                        note: note ?? Self.seconds(TimelineMap.playedUs(fromUs: fromUs, toUs: toUs, in: project)), delete: delete)
    }

    /// The title of a list: "All 5 zooms", and "1 zoom".
    nonisolated static func all(_ count: Int, _ noun: String) -> String { count == 1 ? "1 \(noun)" : "All \(Plural.count(count, noun))" }

    /// When a part of the recording plays: "0:01.1 to 0:05.4", or that it is cut out.
    func plays(fromUs: Int64, toUs: Int64) -> String {
        let spans = TimelineMap.outputSpans(fromUs: fromUs, toUs: toUs, in: project)
        guard let first = spans.first, let last = spans.last else { return "Cut from the edit" }
        return formatClockRange(first.fromUs, last.toUs)
    }

    /// "1.7 s"
    nonisolated static func seconds(_ us: Int64) -> String { String(format: "%.1f s", locale: Locale(identifier: "en_US"), Double(us) / 1_000_000) }

    /// How often the edit leaves something out, and how much.
    var cuts: (count: Int, awayUs: Int64) {
        var cuts = 0, away: Int64 = 0, at: Int64 = 0
        for clip in project.clips.sorted(by: { $0.fromUs < $1.fromUs }) {
            if clip.fromUs > at { (cuts, away) = (cuts + 1, away + clip.fromUs - at) }
            at = max(at, clip.toUs)
        }
        if project.source.durationUs > at { (cuts, away) = (cuts + 1, away + project.source.durationUs - at) }
        return (cuts, away)
    }
}
