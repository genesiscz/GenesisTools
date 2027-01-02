import AppKit
import SwiftUI

/// Heights of the effects area: one lane per `EffectLanes.Resolved`, a lane as tall as its rows.
enum EffectLaneMetrics {
    static let singleRowHeight: CGFloat = RecorderSkin.current.shapes.blockHeight
    static let rowHeight: CGFloat = RecorderSkin.current.shapes.rowHeight
    static let rowGap: CGFloat = 2
    static let laneGap: CGFloat = RecorderSkin.isCutout ? 5 : 6
    /// Overlapping items take a row each, up to this many; past it they share the last row and a +N chip lists them.
    static let rowsShown = 3

    static func height(rows: Int) -> CGFloat {
        let rows = min(max(1, rows), rowsShown)
        return rows == 1 ? singleRowHeight : CGFloat(rows) * rowHeight + CGFloat(rows - 1) * rowGap
    }

    static func rowTop(_ row: Int, rows: Int) -> CGFloat {
        rows <= 1 ? 0 : CGFloat(min(row, rowsShown - 1)) * (rowHeight + rowGap)
    }

    /// Every lane's height and the gaps between them.
    static func contentHeight(_ lanes: [EffectLanes.Resolved]) -> CGFloat {
        guard !lanes.isEmpty else { return 0 }
        return lanes.map { height(rows: $0.rowCount) }.reduce(0, +) + CGFloat(lanes.count - 1) * laneGap
    }

    /// The area's height: every lane, or as many as `maxLanes` before it scrolls (0 shows all).
    static func areaHeight(_ lanes: [EffectLanes.Resolved], maxLanes: Int) -> CGFloat {
        guard maxLanes > 0, lanes.count > maxLanes else { return contentHeight(lanes) }
        // Half of the next lane shows under the fade, so the cut reads as "more below".
        let shown = Array(lanes.prefix(maxLanes))
        return contentHeight(shown) + laneGap + height(rows: lanes[maxLanes].rowCount) / 2
    }
}

extension EffectKind {
    /// The kind's colours, from the window's skin.
    var skinKind: EditorSkin.BlockKind {
        switch self {
        case .zoom: .zoom
        case .hide: .hide
        case .spotlight: .spotlight
        case .text: .text
        case .shape: .shape
        case .speed: .speed
        case .cameraHide: .cameraHide
        }
    }

    var color: Color { RecorderSkin.current.block(skinKind).fill }
}

/// The effect lanes, top to bottom; past `maxLanes` the area scrolls and fades at the cut edge.
struct EffectLanesArea: View {
    @Bindable var model: EditorModel
    let lanes: [EffectLanes.Resolved]
    let scale: TimelineScale
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("recorder.effectLanesArea")
        // A scroll view only when the lanes overflow; lanes that fit are a plain stack with nothing to scroll.
        if EffectLaneMetrics.contentHeight(lanes) <= height + 0.5 {
            stack.frame(width: width, height: height, alignment: .topLeading)
        } else {
            ScrollView(.vertical, showsIndicators: false) {
                stack.scrollOverflowContent()
            }
            .scrollOverflowHints()
            .frame(width: width, height: height, alignment: .topLeading)
        }
    }

    private var stack: some View {
        VStack(alignment: .leading, spacing: EffectLaneMetrics.laneGap) {
            ForEach(lanes) { lane in
                EffectLaneView(model: model, lane: lane, lanes: lanes, scale: scale, width: width)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel(lane.lane.title)
            }
        }
        .frame(width: width, alignment: .topLeading)
    }
}

/// One lane: a click on an empty spot adds what it holds there (a lane of several kinds asks which), a drag adds it
/// over the dragged range, and its items sit in rows when they overlap.
struct EffectLaneView: View {
    @Bindable var model: EditorModel
    let lane: EffectLanes.Resolved
    let lanes: [EffectLanes.Resolved]
    let scale: TimelineScale
    let width: CGFloat
    @State private var dragStart: CGFloat?
    @State private var dragNow: CGFloat?
    @State private var listingOverflow = false
    /// Only so that a change in Settings draws the lane again; `CaptionBlocks` reads the value.
    @AppStorage(CaptionBlocks.joinKey) private var joinsCaptions = true

    private var kinds: [EffectKind] { lane.lane.kinds ?? EffectKind.allCases }
    /// What a click adds: every kind the lane holds that can be added at a time (a speed is added over a range only).
    private var addable: [EffectKind] { kinds }

    var body: some View {
        let _ = RenderProbe.hit("recorder.effectLaneView")
        let rows = lane.rows
        let rowCount = lane.rowCount
        let height = EffectLaneMetrics.height(rows: rowCount)
        let itemHeight = rowCount <= 1 ? height : EffectLaneMetrics.rowHeight
        ZStack(alignment: .topLeading) {
            if !RecorderSkin.isCutout { gutter(height: height) }
            // The offset comes last, after the gesture: `.offset` moves the drawing but not the frame the modifiers
            // after it hit-test (the zoom-lane click once landed one inset right of the pointer).
            RoundedRectangle(cornerRadius: RecorderSkin.current.shapes.lane, style: .continuous)
                // Raised blocks stand on the window itself; only an empty lane shows its place.
                .fill(RecorderPalette.lane.opacity(RecorderSkin.isCutout && !lane.items.isEmpty ? 0.001 : 0.7))
                .frame(width: scale.width(model.durationUs), height: height)
                .overlay(alignment: .center) {
                    if lane.items.isEmpty && dragStart == nil {
                        Label(emptyHint, systemImage: "plus")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(RecorderPalette.dim)
                            .allowsHitTesting(false)
                    }
                }
                .contentShape(Rectangle())
                .gesture(addGesture)
                .contextMenu { laneMenu() }
                // The ground of a lane with items says nothing, and the name of the lane has the same menu.
                .accessibilityHidden(!lane.items.isEmpty)
                .offset(x: scale.inset)
            if let dragStart, let dragNow {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill((kinds.first ?? .zoom).color.opacity(0.45))
                    .frame(width: abs(dragNow - dragStart), height: height)
                    .offset(x: min(dragStart, dragNow))
                    .allowsHitTesting(false)
            }
            let captions = captionBlocks(rows), joined = Set(captions.joined().map(\.item.id))
            ForEach(captions, id: \.first?.item.id) { block in
                CaptionsBlock(model: model, captions: block, scale: scale, height: itemHeight)
                    .offset(y: EffectLaneMetrics.rowTop(block.first.flatMap { rows[$0.item.id] } ?? 0, rows: rowCount))
            }
            ForEach(lane.items.filter { !joined.contains($0.id) }) { item in
                let row = rows[item.id] ?? 0
                let stacked = row >= EffectLaneMetrics.rowsShown && !model.isSelected(item)
                EffectSegment(model: model, item: item, laneID: lane.id, lanes: lanes, scale: scale, height: itemHeight)
                    .opacity(stacked ? 0 : 1)
                    .allowsHitTesting(!stacked)
                    .accessibilityHidden(stacked)
                    .zIndex(model.isSelected(item) ? 1 : 0)
                    .offset(y: EffectLaneMetrics.rowTop(row, rows: rowCount))
            }
            if let overflow = overflow(rows: rows) {
                overflowChip(overflow, rows: rows)
            }
            if RecorderSkin.isCutout { gutter(height: height).staysAtTheLeft().zIndex(3) }
        }
        .frame(width: width, height: height, alignment: .topLeading)
        // A lane is a row: its gutter menu and tooltips are controls only under the pointer.
        .liveRow()
    }

    /// The captions that are too short to read alone, as blocks of neighbours; every other item stands by itself.
    private func captionBlocks(_ rows: [String: Int]) -> [[CaptionBlocks.Placed]] {
        let span = HubPerf.begin("recorder.captions.lane", "\(lane.items.count) items")
        defer { span.end() }
        let spoken = CaptionBlocks.spoken(model.project.texts ?? [])
        guard joinsCaptions, RecorderSkin.isCutout, !spoken.isEmpty else { return [] }
        let chosen = model.selection.ref?.id, placed = TimelineMap.placed(model.project)
        let captions = lane.items.filter { $0.kind == .text && spoken.contains($0.id) && (rows[$0.id] ?? 0) < EffectLaneMetrics.rowsShown }.compactMap { item -> CaptionBlocks.Placed? in
            let spans = TimelineMap.outputSpans(fromUs: item.startUs, toUs: item.endUs, placed: placed)
            guard let first = spans.first, let last = spans.last, last.toUs > first.fromUs else { return nil }
            return .init(item: item, span: first.fromUs..<last.toUs)
        }
        return Dictionary(grouping: captions) { rows[$0.item.id] ?? 0 }.sorted { $0.key < $1.key }
            .flatMap { CaptionBlocks.joined($0.value, chosen: chosen) { scale.width($0) } }.filter { $0.count > 1 }
    }

    private var emptyHint: String {
        guard let first = lane.lane.kinds?.first, lane.lane.kinds?.count == 1 else { return "Click or drag to add an effect" }
        return first == .speed ? "Drag to play a part faster" : "Click or drag to add \(first.title.lowercased())"
    }

    /// The lane's name (an icon in the classic look) in the space left of the movie's start: its menu (add, move, rename, remove).
    private func gutter(height: CGFloat) -> some View {
        MenuButton(items: { laneMenuItems() }) {
            if RecorderSkin.isCutout {
                LaneName(lane.lane.word, height: height)
            } else {
                Image(systemName: lane.lane.kinds?.first?.symbol ?? "square.stack.3d.up")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(RecorderPalette.dim)
                    .frame(width: scale.inset - 6, height: min(height, 22))
            }
        }
        .instantTooltip("\(lane.lane.title): click for the lane's menu")
        .frame(width: scale.inset, height: height, alignment: RecorderSkin.isCutout ? .leading : .center)
        .accessibilityLabel("\(lane.lane.title) lane menu")
    }

    private var addGesture: some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .local)
            .onChanged { value in
                // Local points are the lane's own: its left edge is the movie's start, `inset` in from the strip.
                dragStart = value.startLocation.x + scale.inset
                dragNow = value.location.x + scale.inset
                StepPace.step("recorder.lane.add.drag")
            }
            .onEnded { value in
                StepPace.end("recorder.lane.add.drag")
                defer { dragStart = nil; dragNow = nil }
                let start = value.startLocation.x + scale.inset
                let end = value.location.x + scale.inset
                let click = abs(end - start) < 4
                let fromUs = scale.us(min(start, end))
                let toUs: Int64? = click ? nil : min(model.durationUs, max(fromUs + 500_000, scale.us(max(start, end))))
                let choices = click ? addable.filter { $0 != .speed } : addable
                if choices.count == 1, let kind = choices.first {
                    model.addEffect(kind, fromOut: fromUs, toOut: toUs, lane: lane.id)
                } else if !choices.isEmpty {
                    MenuButtonPresenter.pop(choices.map { kind in
                        .action("Add \(kind.title)", run: { model.addEffect(kind, fromOut: fromUs, toOut: toUs, lane: lane.id) })
                    })
                }
            }
    }

    @ViewBuilder
    private func laneMenu() -> some View {
        ForEach(kinds.filter { $0 != .speed }) { kind in
            Button("Add \(kind.title) at Playhead") { model.addEffect(kind, fromOut: model.clock.outUs, toOut: nil, lane: lane.id) }
        }
        Divider()
        laneEditButtons()
    }

    @ViewBuilder
    private func laneEditButtons() -> some View {
        let index = lanes.firstIndex { $0.id == lane.id } ?? 0
        Button("Rename Lane…") { model.renameLanePrompt(lane.id, current: lane.lane.title) }
        Button("Move Lane Up") { model.moveLane(lane.id, by: -1) }.disabled(index == 0)
        Button("Move Lane Down") { model.moveLane(lane.id, by: 1) }.disabled(index >= lanes.count - 1)
        Button("Remove Lane", role: .destructive) { model.removeLane(lane.id) }
    }

    private func laneMenuItems() -> [MenuButtonItem] {
        let index = lanes.firstIndex { $0.id == lane.id } ?? 0
        var items: [MenuButtonItem] = [.note(lane.lane.title)]
        items += kinds.filter { $0 != .speed }.map { kind in
            .action("Add \(kind.title) at Playhead", run: { model.addEffect(kind, fromOut: model.clock.outUs, toOut: nil, lane: lane.id) })
        }
        items += [
            .divider,
            .action("Rename Lane…", run: { model.renameLanePrompt(lane.id, current: lane.lane.title) }),
            .action("Move Lane Up", enabled: index > 0, run: { model.moveLane(lane.id, by: -1) }),
            .action("Move Lane Down", enabled: index < lanes.count - 1, run: { model.moveLane(lane.id, by: 1) }),
            .action("Remove Lane", run: { model.removeLane(lane.id) }),
        ]
        return items
    }

    /// The items past the last row shown (they share that row): how many, and where the first starts.
    private func overflow(rows: [String: Int]) -> (count: Int, startUs: Int64)? {
        let hidden = lane.items.filter { (rows[$0.id] ?? 0) >= EffectLaneMetrics.rowsShown }
        guard let first = hidden.map(\.startUs).min() else { return nil }
        return (hidden.count, first)
    }

    private func overflowChip(_ overflow: (count: Int, startUs: Int64), rows: [String: Int]) -> some View {
        let out = TimelineMap.outputTime(ofSource: overflow.startUs, in: model.project) ?? 0
        return Button { listingOverflow = true } label: {
            Text(verbatim: "+\(overflow.count)")
                .font(.system(size: 9.5, weight: .bold).monospacedDigit())
                .foregroundStyle(.white)
                .padding(.horizontal, 4)
                .frame(height: EffectLaneMetrics.rowHeight - 4)
                .background(Capsule().fill(Color.black.opacity(0.75)))
                .overlay(Capsule().strokeBorder(Color.white.opacity(0.35), lineWidth: 0.5))
                .contentShape(Capsule())
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip("\(Plural.count(overflow.count, "more item")) overlap this row: click to pick one")
        .accessibilityLabel("\(Plural.count(overflow.count, "more item")) not shown in their own row")
        .popover(isPresented: $listingOverflow, arrowEdge: .bottom) {
            OverflowList(model: model, items: lane.items.filter { (rows[$0.id] ?? 0) >= EffectLaneMetrics.rowsShown }) {
                listingOverflow = false
            }
        }
        .offset(x: max(0, scale.x(out) - 2), y: EffectLaneMetrics.rowTop(EffectLaneMetrics.rowsShown - 1, rows: EffectLaneMetrics.rowsShown) + 2)
        .zIndex(2)
    }

    /// The items under the +N chip, in time order: a click selects one and moves the playhead there.
    private struct OverflowList: View {
        let model: EditorModel
        let items: [EffectItem]
        let done: () -> Void

        var body: some View {
            let _ = RenderProbe.hit("recorder.overflowList")
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: Plural.count(items.count, "more item"))
                    .font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                    .padding(.horizontal, 8).padding(.bottom, 2)
                ForEach(items) { item in
                    HStack(spacing: 8) {
                        Image(systemName: item.kind.symbol).frame(width: 14)
                        Text(verbatim: item.label).lineLimit(1)
                        Spacer(minLength: 12)
                        Text(verbatim: formatClock(TimelineMap.outputTime(ofSource: item.startUs, in: model.project) ?? item.startUs))
                            .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(.secondary)
                    }
                    .font(.system(size: 12.5))
                    .padding(.horizontal, 8).frame(height: 24)
                    .frame(minWidth: 200)
                    .rowButton(cornerRadius: 5) {
                        model.selectEffect(item)
                        done()
                    }
                }
            }
            .padding(8)
        }
    }
}

/// One item on a lane: a click selects it and opens its panel, a drag moves it in time with snapping, an edge trims
/// it, and a right-click offers Edit, Duplicate, Move to Lane and Delete. A speed item is its clip: it does not move.
/// What VoiceOver says for an item on an effect lane: its own label when that already names it ("Zoom 160%", a shape's
/// "Circle" under the "Arrow or Box" family), else the kind and the label ("Text, Title").
func laneItemName(kindTitle: String, label: String) -> String {
    if label.localizedCaseInsensitiveContains(kindTitle) || kindTitle.contains(" or ") {
        return label
    }
    return "\(kindTitle), \(label)"
}

extension EffectItem {
    /// "Zoom 2.0×" for "Zoom 200%", "Hidden: a name" for the name alone, and "Twice as fast".
    var plainLabel: String {
        switch kind {
        case .zoom:
            guard let percent = Double(label.filter(\.isNumber)) else { return label }
            return "Zoom \(String(format: "%.1f", locale: Locale(identifier: "en_US"), percent / 100))×"
        case .hide: return "Hidden: \(label.prefix(1).lowercased() + label.dropFirst())"
        case .speed: return label == speedLabel(2) ? "Twice as fast" : "Speed \(label)"
        default: return label
        }
    }
}

struct EffectSegment: View {
    @Bindable var model: EditorModel
    let item: EffectItem
    let laneID: String
    let lanes: [EffectLanes.Resolved]
    let scale: TimelineScale
    let height: CGFloat
    @State private var moveFrom: (Int64, Int64)?

    private var movable: Bool { item.kind != .speed }
    private var zoom: EditProject.Zoom? { item.kind == .zoom ? model.project.zooms.first { $0.id == item.id } : nil }

    /// The keys of a text or a zoom, where the block has room for them.
    @ViewBuilder private func dots(_ look: LaneBlock.Look, from: CGFloat) -> some View {
        let size = CGSize(width: look.width, height: look.height), id = item.id
        if size.width > 24 {
            if let zoom {
                KeyedDots(model: model, thing: zoom, id: id, scale: scale, from: from, size: size, choose: { model.selectEffect(item, seek: false) }) { change in model.updateZoom(id, change) }
                    .contextMenu { menu() }
            } else if item.kind == .text, let note = model.project.texts?.first(where: { $0.id == id }) {
                KeyedDots(model: model, thing: note, id: id, scale: scale, from: from, size: size, choose: { model.selectEffect(item, seek: false) }) { change in model.updateText(id, change) }
                    .contextMenu { menu() }
            }
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.effectSegment")
        let spans = TimelineMap.outputSpans(fromUs: item.startUs, toUs: item.endUs, in: model.project)
        if let first = spans.first, let last = spans.last {
            let selected = model.isSelected(item)
            let look = look(width: max(8, scale.x(last.toUs) - scale.x(first.fromUs)), selected: selected)
            LaneBlock(look, can: movable ? [.move, .stretch] : [], flash: model.flashToken(item.id),
                      flashStyle: EditorPicture.pulse(cornerRadius: look.radius(RecorderSkin.current)),
                      tag: { DragTimeTag.label(project: model.project, startUs: item.startUs, endUs: item.endUs) },
                      actions: .init(tap: { model.selectEffect(item) }, grab: { _ in
                          moveFrom = (item.startUs, item.endUs)
                          model.selectEffect(item, seek: false)
                      }, drag: move, drop: {
                          moveFrom = nil
                          model.endSnap()
                      }))
                .overlay { if let zoom, hasCurve(look) { ZoomLaneCurve(zoom: zoom) } }
                .contextMenu { menu() }
                .instantTooltip(movable ? "\(item.label): click to edit, drag to move, drag an edge to trim, right-click for more"
                                        : "\(item.label): this clip plays at another speed; click to edit it")
                .accessibilityElement()
                .accessibilityLabel("\(laneItemName(kindTitle: item.kind.title, label: item.label)), \(editRange(model.project, fromUs: item.startUs, toUs: item.endUs).edit)")
                .accessibilityAddTraits(.isButton)
                .accessibilityIdentifier("recorder.\(item.kind.rawValue).\(item.id)")
                // A tap gesture alone gives the element no AXPress, so VoiceOver and agents could not select it.
                .accessibilityAction { model.selectEffect(item) }
                .accessibilityAction(named: "Delete") { model.deleteEffect(item) }
                // Outside the element above, which hides its children: each key stays a button of its own. Its menu stands on the
                // keys only: a menu on nothing is an element without a name and a place.
                .overlay(alignment: .topLeading) { dots(look, from: scale.x(first.fromUs)) }
                .liveRow(selected: selected)
                // Last: the segment and its hit area move together (see EffectLaneView).
                .offset(x: scale.x(first.fromUs))
        }
    }

    @ViewBuilder
    private func menu() -> some View {
        Button("Edit") { model.selectEffect(item) }
        if movable {
            Button("Duplicate") { model.selectEffect(item); model.duplicateSelection() }
            let others = lanes.filter { $0.id != laneID && $0.lane.holds(item.kind) }
            if !others.isEmpty {
                Menu("Move to Lane") {
                    ForEach(others) { other in
                        Button(other.lane.title) { model.moveEffect(item, toLane: other.id) }
                    }
                }
            }
        }
        Divider()
        Button(item.kind == .speed ? "Play at Normal Speed" : "Delete", role: .destructive) { model.deleteEffect(item) }
    }

    /// The curve of a zoom is drawn where its words have a place beside it. With keys of its own it is drawn behind them.
    private func hasCurve(_ look: LaneBlock.Look) -> Bool {
        RecorderSkin.isCutout && (look.wordsRoom != nil || zoom?.track != nil && ZoomLaneCurve.fits(CGSize(width: look.width, height: look.height)))
    }

    private func look(width: CGFloat, selected: Bool) -> LaneBlock.Look {
        let isCutout = RecorderSkin.isCutout, label = isCutout ? item.plainLabel : item.label, isNote = isCutout && item.kind == .text && model.isNote(item.id)
        var look = LaneBlock.Look(width: width, height: height, kind: isNote ? .note : item.kind.skinKind, label: label,
                                  shortLabel: item.kind == .zoom ? label.replacingOccurrences(of: "Zoom ", with: "") : nil,
                                  isSelected: selected, rampIn: isCutout ? 0 : scale.width(Int64(item.easeInMs) * 1000),
                                  rampOut: isCutout ? 0 : scale.width(Int64(item.easeOutMs) * 1000))
        if isCutout, let zoom, zoom.track == nil {
            look.wordsRoom = ZoomLaneCurve.words(zoom, length: LaneBlock.length(look.shortLabel ?? label, size: look.letters), on: CGSize(width: width, height: height))
        }
        // The curve of a zoom says what it is, and the sign would stand on the line.
        look.symbol = isNote ? ToolNames[.notes].symbol : hasCurve(look) ? nil : item.kind.symbol
        look.hasKeys = zoom?.track != nil || item.kind == .text && model.project.texts?.first { $0.id == item.id }?.track != nil
        return look
    }

    private func move(_ drag: LaneDrag) {
        guard let (start, end) = moveFrom else { return }
        if drag.part == .middle {
            let raw = shift(drag.points, start: start, end: end)
            let delta = raw + model.snappedMove(start: start + raw, end: end + raw, excluding: item.id)
            let length = end - start
            let moved = min(max(0, start + delta), model.project.source.durationUs - length)
            model.moveEffect(item, startUs: moved, endUs: moved + length)
            return
        }
        let leading = drag.part == .start
        let delta = TimelineMap.sourceShift(outputDeltaUs: scale.shift(drag.points), atSource: leading ? start : end, in: model.project)
        let edge = model.snapped(leading ? start + delta : end + delta, excluding: item.id)
        if leading {
            model.moveEffect(item, startUs: max(0, min(edge, end - 100_000)), endUs: end)
        } else {
            model.moveEffect(item, startUs: start, endUs: max(start + 100_000, edge))
        }
    }

    /// The source shift of a drag, kept inside the recording.
    private func shift(_ points: CGFloat, start: Int64, end: Int64) -> Int64 {
        let delta = TimelineMap.sourceShift(outputDeltaUs: scale.shift(points), atSource: start, in: model.project)
        return min(max(delta, -start), model.project.source.durationUs - (end - start) - start)
    }

}
