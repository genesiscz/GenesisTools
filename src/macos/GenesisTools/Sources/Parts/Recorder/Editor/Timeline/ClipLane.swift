import AppKit
import SwiftUI

/// The clips; a drag across them selects a range (a band over the lane), and on release a popover asks what to do
/// with it (RangeActions.swift). A click still selects a clip, and a selected clip's edges still trim it.
struct ClipLaneView: View {
    @Bindable var model: EditorModel
    let scale: TimelineScale
    @State private var dragFrom: CGFloat?
    @State private var dragTo: CGFloat?

    var body: some View {
        let _ = RenderProbe.hit("recorder.clipLaneView")
        ZStack(alignment: .topLeading) {
            ForEach(TimelineMap.placed(model.project), id: \.clip.id) { placed in
                ClipView(model: model, placed: placed, scale: scale)
            }
            if RecorderSkin.isCutout { JoinChips(model: model, scale: scale) }
            if let band = bandRange {
                RangeBand(model: model, range: band, scale: scale, live: dragFrom != nil)
            }
        }
        .frame(height: TimelineView.clipLaneHeight, alignment: .topLeading)
        .gesture(DragGesture(minimumDistance: 4, coordinateSpace: .local)
            .onChanged { value in
                // The lane's own points are the timeline's: it sits at the strip's left edge.
                dragFrom = value.startLocation.x
                dragTo = value.location.x
                StepPace.step("recorder.range.drag")
                model.timelineRange = nil
            }
            .onEnded { value in
                StepPace.end("recorder.range.drag")
                HubMainBusy.measure("recorder.timeline.selectRange")
                defer { dragFrom = nil; dragTo = nil }
                let from = scale.us(min(value.startLocation.x, value.location.x))
                let to = scale.us(max(value.startLocation.x, value.location.x))
                model.selectRange(TimelineRange(fromUs: from, toUs: to))
            })
    }

    /// The band while dragging, else the selected range.
    private var bandRange: TimelineRange? {
        if let dragFrom, let dragTo {
            return TimelineRange(fromUs: scale.us(min(dragFrom, dragTo)), toUs: scale.us(max(dragFrom, dragTo)))
        }
        return model.timelineRange
    }
}

/// The dragged range over the frames lane; once the drag ends its popover lists the range actions.
private struct RangeBand: View {
    @Bindable var model: EditorModel
    let range: TimelineRange
    let scale: TimelineScale
    let live: Bool

    var body: some View {
        let _ = RenderProbe.hit("recorder.rangeBand")
        let presented = Binding(get: { !live && model.timelineRange != nil },
                                set: { if !$0 { model.timelineRange = nil } })
        TimelineRangeBand(width: scale.width(range.lengthUs), height: TimelineView.clipLaneHeight)
            .popover(isPresented: presented, arrowEdge: .top) {
                RangeActionsView(model: model, range: range)
                    // It opens over the picture, and a bright one shone through its words. The ground reaches into the arrow.
                    .background { Color(nsColor: .windowBackgroundColor).opacity(0.88).padding(-80) }
            }
            .accessibilityLabel("Selected range from \(formatClock(range.fromUs, tenths: true)) to \(formatClock(range.toUs, tenths: true))")
            .offset(x: scale.x(range.fromUs))
    }
}

private struct ClipView: View {
    @Bindable var model: EditorModel
    let placed: TimelineMap.Placed
    let scale: TimelineScale
    @State private var trimFrom: (Int64, Int64)?

    var body: some View {
        let _ = RenderProbe.hit("recorder.clipView")
        let clip = placed.clip
        let selected = model.selection == .clip(clip.id)
        // A 6 pt gap between clips, so a cut reads as a cut at rest.
        let width = max(6, scale.width(clip.outputDurationUs) - 6)
        FilmstripCanvas(filmstrip: model.filmstrip, span: clip.fromUs..<max(clip.fromUs, clip.toUs))
            .frame(width: width, height: TimelineView.clipLaneHeight)
            .clipShape(RoundedRectangle(cornerRadius: RecorderSkin.current.shapes.clip, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: RecorderSkin.current.shapes.clip, style: .continuous)
                    .strokeBorder(selected ? RecorderPalette.selected : RecorderPalette.ink(0.14), lineWidth: selected ? 2 : 1)
            }
            .overlay(alignment: .topLeading) {
                if clip.speed != 1 {
                    Text(verbatim: speedLabel(clip.speed))
                        .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                        .padding(.horizontal, 5).padding(.vertical, 2)
                        .background(Capsule().fill(Color.black.opacity(0.65)))
                        .foregroundStyle(.white)
                        .padding(5)
                        .allowsHitTesting(false)
                }
            }
            .overlay(alignment: .leading) { trimHandle(leading: true, selected: selected) }
            .overlay(alignment: .trailing) { trimHandle(leading: false, selected: selected) }
            .contentShape(Rectangle())
            .onTapGesture {
                model.selection = .clip(clip.id)
                model.tool = .cut
            }
            .accessibilityElement()
            .accessibilityLabel("Clip \(placed.index + 1), \(formatClock(clip.outputDurationUs))")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("recorder.clip.\(placed.index)")
            .accessibilityAction {
                model.selection = .clip(clip.id)
                model.tool = .cut
            }
            // Last, so the hit area moves with the drawing (every clip's used to sit at the lane's start).
            .offset(x: scale.x(placed.outStartUs) + 3)
    }

    private func trimHandle(leading: Bool, selected: Bool) -> some View {
        // A selected clip's grips: 8 pt bars with a dark notch, so the edge reads as "drag here".
        RoundedRectangle(cornerRadius: 3)
            .fill(selected ? RecorderPalette.selected : Color.white.opacity(0.001))
            .overlay {
                if selected {
                    Capsule().fill(Color.black.opacity(0.55)).frame(width: 2, height: 18)
                }
            }
            .frame(width: selected ? 8 : 9)
            .contentShape(Rectangle())
            .editorResizeCursor()
            // In the window's points: the grip at the end goes with the hand.
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global).onChanged { value in
                if trimFrom == nil {
                    trimFrom = (placed.clip.fromUs, placed.clip.toUs)
                    model.heldPointsPerSecond = scale.pointsPerSecond
                    model.selection = .clip(placed.clip.id)
                }
                guard let (from, to) = trimFrom else { return }
                let delta = Int64(Double(value.translation.width) / scale.pointsPerSecond * 1_000_000 * placed.clip.speed)
                if leading {
                    model.trimClip(placed.clip.id, fromUs: model.snapped(from + delta, excluding: placed.clip.id))
                } else {
                    model.trimClip(placed.clip.id, toUs: model.snapped(to + delta, excluding: placed.clip.id))
                }
            }.onEnded { _ in
                HubMainBusy.measure("recorder.clip.trimDrop")
                trimFrom = nil
                model.heldPointsPerSecond = nil
                model.endSnap()
            })
            .onDisappear { if trimFrom != nil { model.heldPointsPerSecond = nil } }
    }
}

func speedLabel(_ speed: Double) -> String {
    speed == speed.rounded() ? "\(Int(speed))×" : String(format: speed < 0.1 ? "%.2g×" : "%g×", speed)
}
