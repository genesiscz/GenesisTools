import SwiftUI

/// "0:02.9", as the service writes each time, so the clock, the ruler and a sentence say the same.
enum ReadoutTime {
    static func clock(_ us: Int64, tenths: Bool = false) -> String {
        let text = TimelineTime.clock(us, tenths: tenths)
        return text.hasPrefix("0") ? String(text.dropFirst()) : text
    }
}

/// The picture, and below it what was measured over the same time.
struct ReadoutStage: View {
    @Bindable var model: ReadoutModel
    let data: ReadoutData

    var body: some View {
        let _ = RenderProbe.hit("readout.stage")
        VSplitView {
            picture.frame(minHeight: 140, idealHeight: 340, maxHeight: .infinity)
            below.frame(minHeight: 200, idealHeight: 330, maxHeight: .infinity)
        }
    }

    /// One view for the split, whatever it holds: a pane that becomes another view falls to its least height.
    private var picture: some View { ZStack { shown } }

    @ViewBuilder private var shown: some View {
        if data.movie.state == .gone {
            VStack(spacing: 10) {
                EmptyState(symbol: "film.stack", text: "The video is gone", detail: "The values stay. Put the file back to see and measure it again.").fixedSize(horizontal: false, vertical: true)
                PathLabel(path: data.movie.path, color: .secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            PlayerSurface(model.player.av, ground: .black)
                .contentShape(Rectangle())
                .onTapGesture { model.player.toggle() }
                .accessibilityLabel("The video")
                .accessibilityAddTraits(.isButton)
        }
    }

    private var below: some View {
        VStack(spacing: 0) {
            TransportBar(model: model, data: data)
            Divider()
            if let run = model.run, run.state == .running {
                RunStrip(run: run) { Task { await model.stop() } }
                Divider()
            }
            if let problem = model.problem {
                HStack(spacing: 6) {
                    FailureInline(problem, form: .compact, identifier: "readout.problem").fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    IconButton(systemName: "xmark", tooltip: "Close this message") { model.forgetProblem() }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                Divider()
            }
            if data.movie.state == .changed, data.isMeasured {
                ReadoutStrip(symbol: "exclamationmark.triangle.fill", words: "The file changed after it was measured, so the times can be wrong.") {
                    if !model.isRunning { Button("Measure again") { Task { await model.begin(.run) } }.buttonStyle(.kit(.soft, size: .small)) }
                }
                Divider()
            }
            if !data.isMeasured {
                NotMeasuredView(model: model, data: data).id(data.id)
            } else if data.lanes.isEmpty, data.moments.isEmpty, data.rows.isEmpty {
                EmptyState(symbol: "waveform.slash", text: "Nothing could be read from this video",
                           detail: "The list of clues says for each one why.", actionTitle: "Show the clues") { (model.tab, model.showsInspector) = (.clues, true) }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ReadoutLanes(model: model, data: data)
            }
        }
    }
}

private struct TransportBar: View {
    @Bindable var model: ReadoutModel
    let data: ReadoutData

    var body: some View {
        let _ = RenderProbe.hit("readout.transport")
        HStack(spacing: 10) {
            TransportButtons(isPlaying: model.player.isPlaying, refusal: model.player.file == nil ? "There is no video to play" : nil,
                             tips: .init(back: "The moment before (⌘[)", on: "The next moment (⌘])"),
                             canGoBack: model.canStep(-1), canGoOn: model.canStep(1), identifier: "readout.play",
                             toStart: { model.step(-1) }, toggle: { model.player.toggle() }, toEnd: { model.step(1) })
            TransportClock(clock: model.player, durationUs: ReadoutModel.us(data.movie.seconds), identifier: "readout.time") { ReadoutTime.clock($0, tenths: true) }
            Spacer(minLength: 0)
            if data.isMeasured {
                TransportZoom(level: Binding(get: { model.timeline.level }, set: { model.setZoom($0) }), in: 0...1, isFitted: model.isFitted,
                              words: .init(out: "Show more time (⌘−)", into: "Show less time (⌘=)", level: "How much time is in view",
                                           fit: "Show all that was measured (⌘0)"),
                              identifier: "readout.fit", zoom: { model.zoom(by: $0) }, fit: { model.fitTimeline() })
            }
        }
        .padding(.horizontal, 14)
        .frame(height: 38)
    }
}

// MARK: - The lanes

/// Everything that was read, over one time: the moments, the values that stand out, and a curve for each thing that has one.
struct ReadoutLanes: View {
    let model: ReadoutModel
    let data: ReadoutData

    static let names: CGFloat = 158
    static let ruler: CGFloat = 20
    static let strip: CGFloat = 26
    static let lane: CGFloat = 52

    private var found: [ReadoutData.Row] { data.rows.filter(\.standsOut) }
    private var height: CGFloat {
        Self.ruler + Self.strip + (found.isEmpty ? 0 : Self.strip) + CGFloat(data.lanes.count) * Self.lane
    }

    var body: some View {
        let _ = RenderProbe.hit("readout.lanes")
        ScrollView(.vertical) {
            HStack(alignment: .top, spacing: 0) {
                names.frame(width: Self.names)
                Divider().frame(height: height)
                plot
            }
        }
        .accessibilityIdentifier("readout.lanes")
    }

    private var names: some View {
        VStack(alignment: .leading, spacing: 0) {
            Color.clear.frame(height: Self.ruler)
            StripName(title: "Moments", detail: data.moments.isEmpty ? "none" : model.momentIndex.map { "\($0 + 1) of \(data.moments.count)" } ?? "\(data.moments.count)")
            if !found.isEmpty { StripName(title: "Stands out", detail: "\(found.count)") }
            ForEach(data.lanes) { lane in LaneName(model: model, lane: lane, span: data.movie) }
        }
    }

    private var plot: some View {
        let window = model.timeline
        return ZStack(alignment: .topLeading) {
            VStack(spacing: 0) {
                TimelineRuler(durationUs: window.durationUs, scale: window.scale, window: 0...window.width) { ReadoutTime.clock($0, tenths: $1) }.frame(height: Self.ruler)
                MomentStrip(moments: data.moments, chosen: model.momentID, window: window) { model.choose(moment: $0) }.equatable().frame(height: Self.strip)
                if !found.isEmpty {
                    FoundStrip(rows: found, window: window) { row in
                        model.go(to: row.fromSec)
                        model.show(clue: row.clue)
                    }
                    .equatable()
                    .frame(height: Self.strip)
                }
                ForEach(curves) { curve in curve.equatable().frame(height: Self.lane) }
            }
            .background(alignment: .topLeading) { chosen(window) }
            .contentShape(Rectangle())
            .simultaneousGesture(seek(window))
            TimelinePlayhead(clock: model.player, scale: window.scale, durationUs: window.durationUs, top: Self.ruler, bottom: height, trailing: 0,
                             identifier: "readout.playhead") { model.seek(Double($0) / 1_000_000) }
        }
        .coordinateSpace(name: "timeline")
        .frame(height: height, alignment: .topLeading)
        .clipped()
        .timelineHand(pan: { model.pan(by: $0) }, zoom: { factor, x in model.zoom(by: factor, around: window.us(x)) })
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { model.setWidth($0) }
    }

    /// The chosen moment goes through all lanes, so that a curve can be read in it.
    @ViewBuilder private func chosen(_ window: TimelineWindow) -> some View {
        if let moment = model.moment {
            let from = window.scale.x(ReadoutModel.us(moment.fromSec)), to = window.scale.x(ReadoutModel.us(moment.toSec))
            Rectangle().fill(Color.accentColor.opacity(0.10)).frame(width: max(2, to - from), height: height).offset(x: from)
        }
    }

    /// A press in the ruler or on a curve goes there. The two strips choose what stands under the pointer instead.
    private func seek(_ window: TimelineWindow) -> some Gesture {
        DragGesture(minimumDistance: 0, coordinateSpace: .named("timeline")).onChanged { value in
            let strips = Self.ruler..<(Self.ruler + Self.strip * (found.isEmpty ? 1 : 2))
            guard !strips.contains(value.startLocation.y) else { return }
            StepPace.step("readout.lanes.seek.drag")
            model.seek(Double(window.us(value.location.x)) / 1_000_000)
        }.onEnded { _ in StepPace.end("readout.lanes.seek.drag") }
    }

    private var curves: [LaneCurve] {
        guard let shown = model.curves else { return [] }
        return zip(data.lanes, shown.lanes).map { whole, part in
            LaneCurve(id: whole.id, values: part.values, from: shown.fromSec, to: shown.toSec, low: whole.low, high: whole.high, usual: whole.usual?.value,
                      isHill: whole.id.hasPrefix("sound.level"), window: model.timeline)
        }
    }
}

private struct StripName: View {
    let title: String
    let detail: String

    var body: some View {
        HStack {
            Text(verbatim: title)
            Spacer(minLength: 4)
            Text(verbatim: detail).foregroundStyle(.secondary).monospacedDigit()
        }
        .font(.callout)
        .padding(.horizontal, 12)
        .frame(height: ReadoutLanes.strip)
        .accessibilityElement(children: .combine)
    }
}

/// The name of a curve, its value under the playhead, and what is usual.
private struct LaneName: View {
    let model: ReadoutModel
    let lane: ReadoutData.Lane
    let span: ReadoutData.Movie

    private var voice: String? { lane.of.hasPrefix("speaker:") ? String(lane.of.dropFirst(8)) : nil }

    private static func value(of lane: ReadoutData.Lane, at second: Double, in span: ReadoutData.Movie) -> String {
        let length = span.toSec - span.fromSec
        guard length > 0, second >= span.fromSec, second <= span.toSec, !lane.values.isEmpty else { return "" }
        let index = min(lane.values.count - 1, Int((second - span.fromSec) / length * Double(lane.values.count)))
        guard let value = lane.values[index] else { return "no value here" }
        return "\(value.formatted(.number.precision(.fractionLength(lane.digits)).locale(Locale(identifier: "en_US")))) \(lane.unit)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let voice {
                VoiceButton(model: model, voice: voice, title: lane.title)
            } else {
                Text(verbatim: lane.title).lineLimit(1)
            }
            ClockReader(key: lane) { Self.value(of: lane, at: model.player.second, in: span) } content: { now in
                Text(verbatim: now.isEmpty ? " " : now).monospacedDigit()
            }
            if let usual = lane.usual { Text(verbatim: usual.says).foregroundStyle(.secondary).lineLimit(1) }
        }
        .font(.caption)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: ReadoutLanes.lane)
        .overlay(alignment: .top) { Divider() }
        .accessibilityElement(children: .contain)
    }
}

/// Words that name a voice. A press gives it a name.
struct VoiceButton: View {
    let model: ReadoutModel
    let voice: String
    let title: String
    @State private var asksForName = false

    var body: some View {
        Button { asksForName = true } label: { Text(verbatim: title).lineLimit(1) }
            .buttonStyle(.genHoverPlain())
            .instantTooltip(name == nil ? "Give this voice a name" : "Change the name of this voice")
            .popover(isPresented: $asksForName) { VoiceName(model: model, voice: voice, name: name ?? "") { asksForName = false } }
    }

    private var name: String? { model.data?.people[voice] }
}

private struct VoiceName: View {
    let model: ReadoutModel
    let voice: String
    @State var name: String
    let close: () -> Void
    @FocusState private var isTyping: Bool

    var body: some View {
        HStack(spacing: 8) {
            TextField("Name of speaker \(voice)", text: $name).textFieldStyle(.roundedBorder).frame(width: 190).focused($isTyping).onSubmit(save)
            Button("Save", action: save).buttonStyle(.kit(.primary, hue: .play)).disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(14)
        .onAppear { isTyping = true }
    }

    private func save() {
        guard !name.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        close()
        Task { await model.name(voice, name) }
    }
}

/// The place of a span on the timeline, never thinner than a pointer can take.
enum SpanMark {
    static func frame(from: Double, to: Double, in window: TimelineWindow, least: CGFloat) -> (x: CGFloat, width: CGFloat) {
        let scale = window.scale
        let x = scale.x(ReadoutModel.us(from)), width = scale.x(ReadoutModel.us(to)) - x
        return width >= least ? (x, width) : (x + width / 2 - least / 2, least)
    }

    /// What stands under the pointer. Of several the one whose middle is nearest, and a second press takes the next one.
    static func pick<ID: Hashable>(_ marks: [(id: ID, from: Double, to: Double)], at x: CGFloat, in window: TimelineWindow, last: ID?, reach: CGFloat = 5) -> ID? {
        let near = marks.compactMap { mark -> (id: ID, away: CGFloat)? in
            let place = frame(from: mark.from, to: mark.to, in: window, least: 1)
            guard x >= place.x - reach, x <= place.x + place.width + reach else { return nil }
            return (mark.id, abs(x - place.x - place.width / 2))
        }.sorted { $0.away < $1.away }
        guard let at = near.firstIndex(where: { $0.id == last }) else { return near.first?.id }
        return near[(at + 1) % near.count].id
    }
}

/// The moments that are compared. Their colour says nothing about the meter: nobody should hunt for the highest one.
private struct MomentStrip: View, Equatable {
    let moments: [ReadoutData.Moment]
    let chosen: String?
    let window: TimelineWindow
    let choose: (String) -> Void
    @State private var hovered: String?

    nonisolated static func == (a: Self, b: Self) -> Bool { a.chosen == b.chosen && a.window == b.window && a.moments.map(\.id) == b.moments.map(\.id) }

    private var marks: [(id: String, from: Double, to: Double)] { moments.map { ($0.id, $0.fromSec, $0.toSec) } }

    var body: some View {
        let _ = RenderProbe.hit("readout.moments")
        Canvas { context, size in
            for (index, moment) in moments.enumerated() {
                let place = SpanMark.frame(from: moment.fromSec, to: moment.toSec, in: window, least: 3)
                guard place.x < size.width, place.x + place.width > 0 else { continue }
                let box = CGRect(x: place.x + 0.5, y: 4, width: max(2, place.width - 1), height: size.height - 8)
                let isChosen = moment.id == chosen
                let fill: Color = isChosen ? .accentColor : .secondary.opacity(moment.id == hovered ? 0.5 : 0.28)
                context.fill(Path(roundedRect: box, cornerRadius: min(4, box.width / 2)), with: .color(fill))
                guard box.width > 20 else { continue }
                context.draw(Text(verbatim: "\(index + 1)").font(.system(size: 10.5, weight: .medium).monospacedDigit()).foregroundStyle(isChosen ? Color.white : .primary),
                             at: CGPoint(x: box.midX, y: box.midY))
            }
        }
        .contentShape(Rectangle())
        .gesture(SpatialTapGesture().onEnded { tap in
            if let id = SpanMark.pick(marks, at: tap.location.x, in: window, last: chosen) { choose(id) }
        })
        .onContinuousHover { phase in
            if case .active(let at) = phase { hovered = SpanMark.pick(marks, at: at.x, in: window, last: nil) } else { hovered = nil }
        }
        .pointerCursor(hovered != nil)
        .accessibilityChildren {
            ForEach(Array(moments.enumerated()), id: \.element.id) { index, moment in
                Button("Moment \(index + 1), \(moment.at), \(moment.speaker)") { choose(moment.id) }
            }
        }
    }
}

/// The values that stand further from the usual than chance explains.
private struct FoundStrip: View, Equatable {
    let rows: [ReadoutData.Row]
    let window: TimelineWindow
    let choose: (ReadoutData.Row) -> Void
    @State private var last: String?
    @State private var hovered: String?

    nonisolated static func == (a: Self, b: Self) -> Bool { a.window == b.window && a.rows == b.rows }

    private var marks: [(id: String, from: Double, to: Double)] { rows.map { ($0.id, $0.fromSec, $0.toSec) } }
    private var words: String { rows.first { $0.id == hovered }.map { "\($0.title), \($0.at): \($0.value)" } ?? "Values that chance does not explain" }

    var body: some View {
        let _ = RenderProbe.hit("readout.found")
        Canvas { context, size in
            for row in rows {
                let place = SpanMark.frame(from: row.fromSec, to: row.toSec, in: window, least: 4)
                guard place.x < size.width, place.x + place.width > 0 else { continue }
                let box = CGRect(x: place.x, y: 8, width: place.width, height: size.height - 16)
                context.fill(Path(roundedRect: box, cornerRadius: 2), with: .color(.orange.opacity(row.id == hovered ? 1 : 0.75)))
            }
        }
        .contentShape(Rectangle())
        .gesture(SpatialTapGesture().onEnded { tap in
            guard let id = SpanMark.pick(marks, at: tap.location.x, in: window, last: last), let row = rows.first(where: { $0.id == id }) else { return }
            last = id
            choose(row)
        })
        .onContinuousHover { phase in
            if case .active(let at) = phase { hovered = SpanMark.pick(marks, at: at.x, in: window, last: nil) } else { hovered = nil }
        }
        .pointerCursor(hovered != nil)
        .instantTooltip(words)
        .accessibilityChildren { ForEach(rows) { row in Button("\(row.title), \(row.at): \(row.value)") { choose(row) } } }
    }
}

/// One curve. A place where nobody could read a value is a hole and never a zero.
struct LaneCurve: View, Equatable, Identifiable {
    let id: String
    let values: [Double?]
    let from: Double
    let to: Double
    let low: Double
    let high: Double
    let usual: Double?
    /// The sound is a hill from the ground; all others are a line.
    let isHill: Bool
    let window: TimelineWindow

    private static let edge: CGFloat = 5

    private func y(_ value: Double, _ height: CGFloat) -> CGFloat {
        let share = high > low ? (value - low) / (high - low) : 0.5
        return height - Self.edge - CGFloat(min(1, max(0, share))) * (height - 2 * Self.edge)
    }

    /// The runs of values that are in view, as points.
    func runs(in size: CGSize) -> [[CGPoint]] {
        guard !values.isEmpty, to > from else { return [] }
        let step = (to - from) / Double(values.count), scale = window.scale
        let first = max(0, Int((Double(window.startUs) / 1_000_000 - from) / step) - 1)
        let last = min(values.count, Int((Double(window.endUs) / 1_000_000 - from) / step) + 2)
        guard first < last else { return [] }
        var runs: [[CGPoint]] = [[]]
        for index in first..<last {
            guard let value = values[index] else {
                if runs[runs.count - 1].isEmpty == false { runs.append([]) }
                continue
            }
            runs[runs.count - 1].append(CGPoint(x: scale.x(ReadoutModel.us(from + (Double(index) + 0.5) * step)), y: y(value, size.height)))
        }
        return runs.filter { !$0.isEmpty }
    }

    var body: some View {
        let _ = RenderProbe.hit("readout.curve")
        Canvas { context, size in
            for run in runs(in: size) {
                var line = Path()
                if run.count == 1 {
                    line.addEllipse(in: CGRect(x: run[0].x - 1, y: run[0].y - 1, width: 2, height: 2))
                    context.fill(line, with: .color(.accentColor))
                    continue
                }
                line.addLines(run)
                if isHill {
                    line.addLine(to: CGPoint(x: run[run.count - 1].x, y: size.height))
                    line.addLine(to: CGPoint(x: run[0].x, y: size.height))
                    line.closeSubpath()
                    context.fill(line, with: .color(.secondary.opacity(0.35)))
                } else {
                    context.stroke(line, with: .color(.accentColor), style: StrokeStyle(lineWidth: 1.4, lineJoin: .round))
                }
            }
            if let usual {
                var line = Path()
                line.move(to: CGPoint(x: 0, y: y(usual, size.height)))
                line.addLine(to: CGPoint(x: size.width, y: y(usual, size.height)))
                context.stroke(line, with: .color(.secondary), style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
        }
        .overlay(alignment: .top) { Divider() }
        .accessibilityHidden(true)
    }
}
