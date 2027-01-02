import AppKit
import GenesisKitEditing
import SwiftUI

/// The viewport-wide page the scroll view's left edge is in. It changes when a scroll crosses into another page and when
/// the viewport's width changes, which moves the page borders under an unmoved scroll.
private enum TimelineScrollPage: PreferenceKey {
    static var defaultValue: Int { 0 }
    static func reduce(value: inout Int, nextValue: () -> Int) { value = nextValue() }
}

struct TimelineView: View {
    @Bindable var model: EditorModel
    let viewportWidth: CGFloat
    @AppStorage(EditorModel.lanesShownKey) private var lanesShown = 4
    @AppStorage(EditorModel.soundLanesShownKey) private var soundsShown = true
    @AppStorage(EditorModel.displaySwitchLinesKey) private var switchLinesEverywhere = true
    /// The viewport-wide page the scroll view shows: the ruler and the waveforms draw one page each side of it, and redraw only when
    /// the page changes, not on every scroll step.
    @State private var scrollPage = 0

    /// The new look has the time of the playhead on a plate over the ruler.
    static let rulerHeight: CGFloat = RecorderSkin.isCutout ? 30 : 26
    /// The lanes of the new look are lower, because its timeline stands beside the tools and not under them.
    static let clipLaneHeight: CGFloat = RecorderSkin.isCutout ? 56 : 64
    static let audioLaneHeight: CGFloat = RecorderSkin.isCutout ? 36 : 30
    static let sourceRowHeight: CGFloat = RecorderSkin.isCutout ? 24 : 34
    static let musicLaneHeight: CGFloat = 14
    static let marksLaneHeight: CGFloat = 16
    static let laneGap: CGFloat = RecorderSkin.isCutout ? 6 : 8
    /// First row below the ruler (the effects begin here on a recording with no picture layers).
    static let effectsTop: CGFloat = rulerHeight + (RecorderSkin.isCutout ? 0 : 10)
    /// Where the movie starts: the new look writes the name of each lane before it.
    static let inset: CGFloat = RecorderSkin.isCutout ? 86 : 28
    static let trailing: CGFloat = RecorderSkin.isCutout ? 20 : 28
    nonisolated static let space = "recorder.timeline.scroll"

    /// Fitted, the whole edit fills the strip between the two insets, so nothing runs past the window's edge.
    private var fit: Double { Self.fit(model, width: viewportWidth) }
    private var scale: TimelineScale { Self.scale(model, width: viewportWidth) }

    /// The viewport-wide page that the left edge of the scroll is in.
    nonisolated static func scrollPage(offset: CGFloat, viewport: CGFloat) -> Int { Int(max(0, offset) / max(1, viewport)) }

    /// What the ruler and the waveforms draw while the scroll is in `page`: that page and one at each side.
    nonisolated static func drawnWindow(page: Int, viewport: CGFloat) -> ClosedRange<CGFloat> {
        CGFloat(page - 1) * max(1, viewport)...CGFloat(page + 2) * max(1, viewport)
    }

    static func fit(_ model: EditorModel, width: CGFloat) -> Double {
        model.heldPointsPerSecond ?? Double(max(200, width - inset - trailing)) / max(0.5, Double(model.durationUs) / 1_000_000)
    }

    static func scale(_ model: EditorModel, width: CGFloat) -> TimelineScale {
        TimelineScale(pointsPerSecond: model.pointsPerSecond > 0 ? model.pointsPerSecond : fit(model, width: width), inset: inset)
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.timelineView")
        let scale = scale
        let layout = TimelineLayout(model: model, lanesShown: lanesShown, soundsShown: soundsShown)
        let contentWidth = max(viewportWidth, scale.x(model.durationUs) + Self.trailing)
        let drawn = Self.drawnWindow(page: scrollPage, viewport: viewportWidth)
        ScrollView([.horizontal, .vertical], showsIndicators: true) {
            ZStack(alignment: .topLeading) {
                TimelineRuler(durationUs: model.durationUs, scale: scale, window: drawn)
                    .frame(width: contentWidth, height: Self.rulerHeight)
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                        StepPace.step("recorder.scrub.drag")
                        model.seek(scale.us(value.location.x))
                    }.onEnded { _ in StepPace.end("recorder.scrub.drag") })
                // Each lane is a named group for VoiceOver, so "Zooms, 3 items" says which lane the cursor is in.
                if !model.layerRows.isEmpty {
                    LayerRowsView(model: model, scale: scale)
                        .frame(width: contentWidth)
                        .offset(y: Self.effectsTop)
                }
                EffectLanesArea(model: model, lanes: layout.lanes, scale: scale, width: contentWidth, height: layout.effectsHeight)
                    .offset(y: layout.effectRowsTop)
                if let plan = model.displayPlan, layout.displays {
                    DisplayRowsView(model: model, plan: plan, scale: scale)
                        .frame(width: contentWidth, alignment: .topLeading)
                        .offset(y: layout.displaysTop)
                }
                ClipLaneView(model: model, scale: scale)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel("Clips")
                    .offset(y: layout.clipTop)
                if let guide = model.snapGuideUs, let out = TimelineMap.outputTime(ofSource: guide, in: model.project) {
                    Rectangle().fill(Color.yellow.opacity(0.9))
                        .frame(width: 1, height: layout.lanesBottom - Self.rulerHeight)
                        .offset(x: scale.x(out), y: Self.rulerHeight)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
                if layout.marks {
                    MarksLaneView(model: model, scale: scale)
                        .offset(y: layout.marksTop)
                }
                if layout.audio {
                    AudioLaneView(model: model, scale: scale)
                        .offset(y: layout.audioTop)
                }
                if layout.soundHeight > 0 {
                    SoundLanesView(model: model, scale: scale, drawnX: drawn)
                        .frame(width: contentWidth)
                        .offset(y: layout.soundTop)
                }
                if layout.music, let music = model.project.audio.music {
                    MusicLaneView(model: model, music: music, scale: scale)
                        .offset(y: layout.musicTop)
                }
                // Over every lane (it takes no clicks), so the frames show where the picture changes display too.
                if let plan = model.displayPlan, layout.displays, switchLinesEverywhere {
                    DisplaySwitchLines(model: model, plan: plan, scale: scale)
                        .frame(width: contentWidth, height: layout.lanesBottom - Self.rulerHeight, alignment: .topLeading)
                        .offset(y: Self.rulerHeight)
                }
                if let part = model.exportPart {
                    PartBand(model: model, scale: scale, part: part, layout: layout)
                }
                PlayheadView(clock: model.clock, scale: scale, model: model, layout: layout)
                if RecorderSkin.isCutout { DrawnLaneNames(layout: layout) }
            }
            .frame(width: contentWidth, height: layout.totalHeight, alignment: .topLeading)
            .background(GeometryReader { geo in
                Color.clear.preference(key: TimelineScrollPage.self,
                                       value: Self.scrollPage(offset: -geo.frame(in: .named(Self.space)).minX, viewport: viewportWidth))
            })
            .dropDestination(for: URL.self) { urls, _ in
                guard urls.count == 1, let url = urls.first else { return false }
                return model.acceptLayerFile(url)
            }
        }
        .coordinateSpace(name: Self.space)
        .onPreferenceChange(TimelineScrollPage.self) { page in
            if page != scrollPage { scrollPage = page }
        }
        .modifier(TimelineScrollWatch(viewport: viewportWidth, page: $scrollPage))
        .modifier(TimelineFollowsPlayhead(clock: model.clock, room: .init(scale: scale, viewport: viewportWidth, content: contentWidth)))
        .background(RecorderPalette.window)
        .onAppear { model.fittedPointsPerSecond = fit }
        .onChange(of: fit) { _, value in model.fittedPointsPerSecond = value }
    }
}

/// A scroll lays nothing out again, so the preference of the content does not hear of it: what the lanes draw stayed
/// where the last layout left it, and the ruler and the waveforms ended before the end of the movie. macOS 15 tells
/// the scroll itself.
private struct TimelineScrollWatch: ViewModifier {
    let viewport: CGFloat
    @Binding var page: Int

    func body(content: Content) -> some View {
        let _ = RenderProbe.hit("recorder.timelineScrollWatch")
        if #available(macOS 15, *) {
            content.onScrollGeometryChange(for: Int.self) { geometry in
                TimelineView.scrollPage(offset: geometry.contentOffset.x + geometry.contentInsets.leading, viewport: viewport)
            } action: { _, next in
                page = next
            }
        } else {
            content
        }
    }
}

/// The view goes with the playhead when it leaves the screen (TimelineFollow). macOS 15 can be told where to scroll to.
private struct TimelineFollowsPlayhead: ViewModifier {
    struct Room: Equatable {
        let scale: TimelineScale
        let viewport: CGFloat
        let content: CGFloat
    }

    let clock: PlayheadClock
    let room: Room

    func body(content: Content) -> some View {
        let _ = RenderProbe.hit("recorder.timelineFollowsPlayhead")
        if #available(macOS 15, *) { content.modifier(Follower(clock: clock, room: room)) } else { content }
    }

    /// What the last scroll and the last layout left. Nothing is drawn from it.
    @MainActor private final class Seen {
        var offset: CGFloat = 0
        var us: Int64 = 0
        var room: Room?
        var late: TimelineFollow.Late?
    }

    @available(macOS 15, *)
    private struct Follower: ViewModifier {
        let clock: PlayheadClock
        let room: Room
        @State private var position = ScrollPosition()
        @State private var seen = Seen()
        @State private var watch = ClockWatch<Int64>()

        func body(content: Content) -> some View {
            let _ = RenderProbe.hit("recorder.timelineFollower")
            content
                .scrollPosition($position)
                .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.x + $0.contentInsets.leading } action: { seen.offset = $1 }
                .onChange(of: room, initial: true) { old, next in
                    seen.room = next
                    // Its place is in points of the scale before.
                    if old.scale != next.scale { seen.late = nil }
                    guard old.scale != next.scale, let offset = TimelineFollow.zoomed(from: old.scale.x(seen.us), to: next.scale.x(seen.us), offset: seen.offset,
                                                                                     viewport: next.viewport, content: next.content) else { return }
                    position.scrollTo(x: offset)
                }
                .onAppear {
                    seen.us = clock.outUs
                    watch.took = { moved(to: $0) }
                    watch.follow { clock.outUs }
                }
                .onDisappear { watch.stop() }
        }

        private func moved(to us: Int64) {
            let old = seen.us
            seen.us = us
            // A hand that holds the playhead moves it itself.
            guard let room = seen.room,
                  let offset = TimelineFollow.follow(from: room.scale.x(old), to: room.scale.x(us), offset: seen.offset, viewport: room.viewport, content: room.content,
                                                     isPressed: NSEvent.pressedMouseButtons & 1 != 0, late: &seen.late)
            else { return }
            position.scrollTo(x: offset)
        }
    }
}

/// Positions on the shared ruler: picture layers, effects, clips and marks, the overview waveform, source rows and music.
struct TimelineLayout: Equatable {
    var lanes: [EffectLanes.Resolved]
    var effectsHeight: CGFloat
    var layerHeight: CGFloat
    var soundHeight: CGFloat
    /// A frames recording's proxy with a display plan: one row per display, saying which display shows when.
    var displays: Bool
    var displayRows: Int
    var marks: Bool
    var audio: Bool
    var music: Bool

    @MainActor
    init(model: EditorModel, lanesShown: Int = EditorModel.lanesShown,
         soundsShown: Bool = UserDefaults.standard.flag(EditorModel.soundLanesShownKey, true)) {
        let project = model.project
        lanes = model.effectLanes
        effectsHeight = EffectLaneMetrics.areaHeight(lanes, maxLanes: lanesShown)
        layerHeight = CGFloat(model.layerRows.count) * TimelineView.sourceRowHeight
        soundHeight = soundsShown ? CGFloat(model.soundRows.count) * TimelineView.sourceRowHeight : 0
        displays = !(model.displayPlan?.ranges.isEmpty ?? true)
        displayRows = displays ? model.displayPlan?.rows.count ?? 0 : 0
        marks = !model.markers.isEmpty || !model.reviewComments.isEmpty
            || (project.captions?.show == true && !model.zoom.captionLines.isEmpty)
            || (project.keys?.show == true && !(model.cursor?.keys ?? []).isEmpty)
        // Until the waveform is read, keep the lane, so a movie with sound does not jump once it loads.
        audio = !model.waveform.loaded || model.waveform.hasAudio || !model.overviewPeaks.isEmpty
        music = project.audio.music != nil
    }

    var effectRowsTop: CGFloat { TimelineView.effectsTop + layerHeight }
    var displaysTop: CGFloat { effectRowsTop + effectsHeight + TimelineView.laneGap }
    var clipTop: CGFloat { displaysTop + DisplayRowsView.height(rows: displayRows) }
    var marksTop: CGFloat { clipTop + TimelineView.clipLaneHeight + 4 }
    var audioTop: CGFloat { marksTop + (marks ? TimelineView.marksLaneHeight + 4 : 0) }
    var soundTop: CGFloat { audio ? audioTop + TimelineView.audioLaneHeight + 4 : audioTop }
    var musicTop: CGFloat { soundTop + soundHeight }
    /// The bottom of the last lane shown.
    var lanesBottom: CGFloat {
        if music { return musicTop + TimelineView.musicLaneHeight }
        if soundHeight > 0 { return musicTop }
        return audio ? audioTop + TimelineView.audioLaneHeight : audioTop - 2
    }
    var totalHeight: CGFloat { lanesBottom + 16 }

    /// All lanes, or the most lanes that stand whole within `most` points: a lane that is cut reads as a fault.
    func height(atMost most: CGFloat) -> CGFloat {
        guard totalHeight > most else { return totalHeight }
        let row = TimelineView.sourceRowHeight
        // The rows of the picture layers, then the effects, the displays and the clips: a limit inside one ends before it.
        let above = stride(from: TimelineView.effectsTop, through: effectRowsTop, by: row) + [displaysTop, clipTop]
        let ends = above + [marksTop, audioTop, soundTop] + stride(from: soundTop + row, through: musicTop, by: row)
        return ends.last { $0 <= most } ?? most
    }
}

/// The display switches as faint lines through every lane, so a cut, a zoom or a sound can be lined up with the moment
/// the picture changes display (setting "Switch lines through every lane"; off: only through the display rows).
private struct DisplaySwitchLines: View {
    @Bindable var model: EditorModel
    let plan: DisplayPlan
    let scale: TimelineScale

    var body: some View {
        let _ = RenderProbe.hit("recorder.displaySwitchLines")
        Canvas { context, size in
            var path = Path()
            for atUs in plan.switches {
                guard let out = TimelineMap.outputTime(ofSource: atUs, in: model.project) else { continue }
                let x = scale.x(out)
                path.addRect(CGRect(x: x - 0.5, y: 0, width: 1, height: size.height))
            }
            context.fill(path, with: .color(RecorderPalette.ink(0.35)))
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The part an export writes, marked with I and O. Its times, Export and the clear button sit beside the clock
/// (`PartPill`), clear of the playhead's split button.
private struct PartBand: View {
    @Bindable var model: EditorModel
    let scale: TimelineScale
    let part: (fromUs: Int64, toUs: Int64)
    let layout: TimelineLayout

    var body: some View {
        let _ = RenderProbe.hit("recorder.partBand")
        TimelinePartBand(range: part.fromUs..<max(part.fromUs, part.toUs), scale: scale, durationUs: model.durationUs,
                         leastUs: TimelineMap.minimumClipUs, top: TimelineView.rulerHeight,
                         height: layout.lanesBottom - TimelineView.rulerHeight + 2,
                         tips: ("Drag to move where the part starts", "Drag to move where the part ends")) { range in
            model.partInUs = range.lowerBound
            model.partOutUs = range.upperBound
        }
        .accessibilityLabel("Export part from \(formatClock(part.fromUs, tenths: true)) to \(formatClock(part.toUs, tenths: true))")
    }
}

/// The kit's playhead with the split button beside it.
struct PlayheadView: View {
    let clock: PlayheadClock
    let scale: TimelineScale
    let model: EditorModel
    let layout: TimelineLayout

    var body: some View {
        let _ = RenderProbe.hit("recorder.playheadView")
        TimelinePlayhead(clock: clock, scale: scale, durationUs: model.durationUs, top: TimelineView.rulerHeight,
                         bottom: layout.lanesBottom, trailing: TimelineView.trailing, identifier: "recorder.playhead") { us in
            model.player.pause()
            model.seek(us)
        } beside: { us, x in
            // The new look has a key for it in the row over the timeline.
            if !RecorderSkin.isCutout { splitButton(at: us, x: x) }
        }
    }

    /// On the clip lane's top edge beside the playhead, where the cut lands; greyed at a clip edge.
    private func splitButton(at us: Int64, x: CGFloat) -> some View {
        let canSplit = TimelineMap.canSplit(model.project, atOutput: us)
        return IconButton(systemName: "scissors", tooltip: canSplit ? "Split the clip at the playhead (S)" : "No cut here: the playhead is at a clip edge",
                          size: 11) {
            model.splitAtPlayhead()
        }
        .disabled(!canSplit)
        .opacity(canSplit ? 1 : 0.45)
        .frame(width: 24, height: 20)
        .background(Capsule().fill(Color(white: 0.24)))
        .overlay(Capsule().strokeBorder(Color.white.opacity(0.15), lineWidth: 1))
        .offset(x: min(x + 5, max(0, scale.x(model.durationUs) - 24)), y: layout.clipTop + 4)
        .accessibilityIdentifier("recorder.split")
    }

    nonisolated static var grip: CGSize { PlayheadKnob.grip }

    nonisolated static func spoken(_ atUs: Int64, of durationUs: Int64) -> String {
        TimelineTime.spoken(atUs, of: durationUs)
    }
}
