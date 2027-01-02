import SwiftUI

/// Which pieces of the movie play, in what order and how fast, and what can go.
struct CutPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.cutPage")
        let placed = TimelineMap.placed(model.project), chosen = context.chosen("piece").flatMap { id in placed.first { $0.clip.id == id } }
        WithWordCuts(model: model) { cuts in
            ToolPage(.cut, says: chosen.map { "Piece \($0.index + 1) of \(placed.count)" } ?? Plural.count(placed.count, "piece")) {
                if model.hasTranscript {
                    WordCutTiles(model: model, cuts: cuts, hasSplit: true)
                } else {
                    WideButton(title: "Split at the playhead", systemImage: "scissors") { model.splitAtPlayhead() }.instantTooltip("Splits the piece under the playhead in two (S)")
                }
            } chosen: {
                if let chosen { PieceValues(model: model, placed: chosen, count: placed.count) }
                if model.hasTranscript { WordCutValues(model: model, cuts: cuts) }
                // With a second piece the joins have a tool of their own.
                if placed.count < 2 { ToolSection { TransitionsControls(model: model) } }
                ToolSection { StillPartsSection(model: model) }
                ToolSection { WaitsSection(model: model) }
            }
        }
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.cut, owns: ["piece"], key: RecorderTools.key(.cut), says: { _ in
            let pieces = Plural.count(model.project.clips.count, "piece"), cuts = model.cuts
            return cuts.count == 0 ? "\(pieces), nothing is out" : "\(pieces), \(EditorModel.seconds(cuts.awayUs)) are out"
        }, list: { context in
            let placed = TimelineMap.placed(model.project)
            return AnyView(ToolItems(.cut, title: EditorModel.all(placed.count, "piece"), items: placed.map { piece in
                let speed = piece.clip.speed == 1 ? nil : ", \(speedLabel(piece.clip.speed))"
                // By its place in the edit and not by its first moment in the movie: a replay plays the same part again.
                return ToolItem(ItemRef(kind: "piece", id: piece.clip.id), title: model.pieceName(piece.clip) ?? "Piece \(piece.index + 1)", time: shownClock(piece.outStartUs),
                                note: EditorModel.seconds(piece.clip.outputDurationUs) + (speed ?? ""))
            }, context: context))
        }) { AnyView(CutPage(model: model, context: $0)) }
    }
}

/// One piece: its ends, its speed, its place, and what it can become one with.
private struct PieceValues: View {
    @Bindable var model: EditorModel
    let placed: TimelineMap.Placed
    let count: Int

    private static let speeds: [Double] = [0.5, 1, 1.5, 2, 4, 8]

    var body: some View {
        let _ = RenderProbe.hit("recorder.pieceValues")
        let clip = placed.clip, id = clip.id, end = Double(model.project.source.durationUs) / 1_000_000, from = Double(clip.fromUs) / 1_000_000, to = Double(clip.toUs) / 1_000_000
        ToolSection("This piece", value: shownRange(placed.outStartUs, placed.outEndUs)) {
            FittedNumbers([
                number("from", "Starts", from, 0...max(0.01, to - 0.02), help: "The second of the movie where this piece starts. Less brings back what was cut before it") { model.trimClip(id, fromUs: Int64($0 * 1_000_000)) },
                number("to", "Ends", to, min(end, from + 0.02)...max(end, from + 0.03), help: "The second of the movie where this piece ends") { model.trimClip(id, toUs: Int64($0 * 1_000_000)) },
                number("speed", "Speed", clip.speed, EditProject.clipSpeed, words: NumberWords.times, help: "Under 0.25× it is a slow motion without sound") { model.setSpeed(id, $0) },
            ])
            GenSegmentedTabs("Speed", items: Self.speeds.map { .init($0, speedLabel($0)) }, selection: Binding(get: { clip.speed }, set: { model.setSpeed(id, $0) }),
                             minSegmentWidth: 38, identifier: "recorder.clip.speed", fillsWidth: true)
                .padding(.vertical, 2)
            if count > 1 {
                ToolLine("Plays as") {
                    IconButton(systemName: "chevron.left", tooltip: "Play it earlier (⌥←)", size: 12) { model.movePiece(id, by: -1) }.disabled(placed.index == 0).accessibilityIdentifier("recorder.clip.earlier")
                    Text(verbatim: "\(placed.index + 1) of \(count)").font(.system(size: 12.5, weight: .bold, design: .rounded).monospacedDigit()).foregroundStyle(RecorderPalette.text).frame(minWidth: 52)
                    IconButton(systemName: "chevron.right", tooltip: "Play it later (⌥→)", size: 12) { model.movePiece(id, by: 1) }.disabled(placed.index == count - 1).accessibilityIdentifier("recorder.clip.later")
                }
            }
            HStack(spacing: 8) {
                if let pair = model.pieceToJoin(id, next: true) { join(pair, "Join with the next") } else if let pair = model.pieceToJoin(id, next: false) { join(pair, "Join with the last") }
                Button(role: .destructive) { model.delete(.clip(id)) } label: { Label("Take it out", systemImage: "trash") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).disabled(count < 2)
                    .instantTooltip(count < 2 ? "The only piece stays. Split it first, then take out the part that you do not want" : "Takes this piece out of the edit (⌫)").accessibilityIdentifier("recorder.clip.delete")
            }
            .padding(.vertical, 3)
        }
    }

    private func join(_ pair: (first: EditProject.Clip, second: EditProject.Clip), _ title: String) -> some View {
        let back = pair.second.fromUs - pair.first.toUs
        return Button(title) { model.joinPieces(pair) }.buttonStyle(EditorKeyStyle(height: 34, fills: true))
            .instantTooltip(back == 0 ? "Both become one piece" : "Both become one piece, and the \(EditorModel.seconds(back)) between them play again").accessibilityIdentifier("recorder.clip.join")
    }

    private func number(_ id: String, _ title: String, _ value: Double, _ range: ClosedRange<Double>, step: Double = 0.01, words: @escaping (Double) -> String = NumberWords.seconds, help: String,
                        set: @escaping (Double) -> Void) -> InspectorRow {
        InspectorRow("recorder.clip.\(id)", title, .number(.init(value, in: range, step: step, words: words, move: set)), help: help)
    }
}
