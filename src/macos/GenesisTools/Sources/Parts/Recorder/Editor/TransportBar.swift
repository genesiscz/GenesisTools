import SwiftUI

/// The bar under the preview: the clock with the marked part, the play buttons, Add Lane and the timeline's scale. The
/// clock, the buttons and the scale are the kit's (GenesisKitEditing).
struct TransportBar: View {
    @Bindable var model: EditorModel
    @State private var dropSettings = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.transportBar")
        HStack(spacing: 16) {
            HStack(spacing: 10) {
                TransportClock(clock: model.clock, durationUs: model.durationUs, identifier: "recorder.clock")
                    .fixedSize()
                if let part = model.exportPart { PartPill(model: model, part: part) }
            }
            .frame(minWidth: 130, maxWidth: 250, alignment: .leading)
            Spacer(minLength: 8)
            TransportButtons(isPlaying: model.isPlaying,
                             refusal: model.previewProblem == nil ? nil : "Nothing to play: the preview has no picture",
                             identifier: "recorder.play", toStart: { model.seek(0) }, toggle: { model.togglePlay() },
                             toEnd: { model.seek(model.durationUs) })
            Spacer(minLength: 8)
            MenuButton(items: {
                [.action(EditorModel.addLayerTitle, run: { model.chooseLayerFile() }),
                 .action("Layer Drop Settings…", run: { dropSettings = true }), .divider]
                    + EditorModel.laneChoices.map { choice in .action(choice.title, run: { model.addLane(kinds: choice.kinds) }) }
            }) {
                Label("Add Lane", systemImage: "rectangle.stack.badge.plus")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(RecorderPalette.text)
                    .frame(minHeight: 24)
                    .contentShape(Rectangle())
            }
            .instantTooltip("Add an image, video, or effect lane")
            .accessibilityIdentifier("recorder.timeline.addLane")
            .fixedSize()
            .popover(isPresented: $dropSettings) { LayerDropSettings() }
            TransportZoom(level: $model.pointsPerSecond, in: 0...400, isFitted: model.pointsPerSecond == 0,
                          identifier: "recorder.timeline.fit", zoom: { model.zoomTimeline(by: $0) },
                          fit: { model.pointsPerSecond = 0 })
            .frame(minWidth: 90, maxWidth: 250, alignment: .trailing)
        }
        .padding(.horizontal, 18)
        .frame(height: 52)
        .background(RecorderPalette.panel)
    }
}

/// The marked part beside the clock: its length (the times in the tooltip), Export Part, and a clear button.
struct PartPill: View {
    @Bindable var model: EditorModel
    let part: (fromUs: Int64, toUs: Int64)

    var body: some View {
        let _ = RenderProbe.hit("recorder.partPill")
        HStack(spacing: 6) {
            Text(verbatim: "Part \(String(format: "%.1f s", Double(part.toUs - part.fromUs) / 1_000_000))")
                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                .instantTooltip("From \(formatClock(part.fromUs, tenths: true)) to \(formatClock(part.toUs, tenths: true)); drag its edges on the timeline")
            Button("Export") { model.tool = .export; model.export() }
                .buttonStyle(.genHoverPlain())
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(RecorderSkin.current.mark)
                .instantTooltip("Export only this part")
                .accessibilityIdentifier("recorder.part.export")
            IconButton(systemName: "xmark", tooltip: "Clear the part (the export writes everything again)", size: 9) { model.clearPart() }
                .accessibilityIdentifier("recorder.part.clear")
        }
        .padding(.leading, 9).padding(.trailing, 4).padding(.vertical, 3)
        .background(Capsule().fill(RecorderSkin.current.mark.opacity(0.16)))
        .overlay(Capsule().strokeBorder(RecorderSkin.current.mark.opacity(0.55), lineWidth: 1))
        .fixedSize()
    }
}
