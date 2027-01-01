import SwiftUI

/// One control with its value and what to do with a new one. An effect and its condition both have such controls.
@MainActor
struct ParamHandle {
    /// The rows of a control that holds many lines. Each line is a change of its own.
    struct Lines {
        let all: [ClipsLine]
        let own: [ClipsLine]
        /// The words before a person changed them, as far as this window saw them.
        let heard: (ClipsLine) -> String?
        let go: (ClipsLine) -> Void
        /// "" shows nothing at that time, and nil brings back what was heard.
        let write: (String?, ClipsLine) -> Void
    }

    let param: ClipsParam
    let value: ClipsValue?
    var options: [ClipsParam.Option] = []
    var lines: Lines?
    /// The value moves under the hand.
    let move: (ClipsValue) -> Void
    /// The hand rests on this value.
    let settle: (ClipsValue) -> Void
}

extension ClipsWindowModel {
    func handle(_ param: ClipsParam, of proposal: ClipsProposal) -> ParamHandle {
        ParamHandle(param: param, value: edit.value(param, of: proposal), options: proposal.options(of: param),
                    lines: param.kind == .lines ? lines(of: proposal) : nil,
                    move: { [weak self] in
                        StepPace.step("clips.param.drag")
                        self?.move(param, to: $0, of: proposal)
                    },
                    settle: { [weak self] value in
                        guard let self else { return }
                        StepPace.end("clips.param.drag")
                        let saved = (proposal.values?[param.id] ?? nil) ?? param.default
                        guard saved != value else { return self.edit.drop() }
                        HubMainBusy.measure("clips.editor.value")
                        self.edit.set([param.id: value], of: proposal.id, at: self.player.second)
                        self.settle(self.name(of: param, from: saved, to: value, in: proposal))
                    })
    }

    private func lines(of proposal: ClipsProposal) -> ParamHandle.Lines {
        .init(all: proposal.allLines, own: proposal.ownLines, heard: { [edit] in edit.heard[$0.fromSec] },
              go: { [weak self] in self?.show($0.fromSec) },
              write: { [weak self] in self?.write($0, to: $1, of: proposal.id) })
    }

    func handle(_ param: ClipsParam, of chance: ClipsChance) -> ParamHandle {
        ParamHandle(param: param, value: edit.value(param, of: chance),
                    move: { [weak self] in
                        StepPace.step("clips.param.drag")
                        self?.edit.attempt([param.id: $0], of: chance.effect)
                    },
                    settle: { [weak self] value in
                        guard let self else { return }
                        StepPace.end("clips.param.drag")
                        HubMainBusy.measure("clips.editor.value")
                        self.edit.attempt([param.id: value], of: chance.effect)
                        self.settleWhen("\(param.label) \(value.number.map(param.words) ?? "") for \(self.title(ofEffect: chance.effect))")
                    })
    }
}

/// A control of the service as a row of the editing blocks: the label on the left, the control over the rest. Only what
/// clips alone have is drawn here.
struct ParamControl: View {
    let handle: ParamHandle
    var labels = InspectorRows.Labels.beside(104)
    /// Some values are set on the picture or on the timeline; this shows the way there.
    var point: (() -> Void)?
    private var param: ClipsParam { handle.param }

    var body: some View {
        let _ = RenderProbe.hit("clips.paramControl")
        switch param.kind {
        case .text:
            wide { InspectorTextField(param.label, value: handle.value?.text ?? "", move: { handle.move(.text($0)) }, settle: { handle.settle(.text($0)) }) }
        case .lines:
            wide { if let lines = handle.lines { LinesControl(lines: lines) } }
        default:
            InspectorRows([row], labels: labels)
        }
    }

    /// The same control as data, for a page that lays its rows out itself.
    var row: InspectorRow { InspectorRow(param.id, param.label, control, help: param.help) }

    /// Words need the whole width.
    private func wide(@ViewBuilder _ control: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: param.label).font(.callout).foregroundStyle(.secondary).help(param.help ?? "")
            control()
        }
    }

    private var control: InspectorRow.Control {
        switch param.kind {
        case .number: .number(number)
        case .choice: .choice(.init(handle.value?.text, handle.options.map { .init($0.id, $0.title) }) { handle.settle(.text($0)) })
        case .toggle: .toggle(handle.value?.flag ?? false) { handle.settle(.flag($0)) }
        case .color: .color(handle.value?.text, usual: Self.colors, move: { handle.move(.text($0)) }, settle: { handle.settle(.text($0)) })
        case .place: own(PlaceControl(handle: handle))
        case .span: own(SpanControl(handle: handle))
        case .box:
            if param.of == .source, let point {
                own(Button("Show me on the picture") { point() }.buttonStyle(.clipsKey(.paper)))
            } else {
                own(hint("Drag it on the picture"))
            }
        case .text, .lines, nil: own(hint("A newer version of the window can change this"))
        }
    }

    private var number: InspectorRow.Number {
        // Without a number the effect decides, and the slider stands in the middle until a hand takes it.
        let set = handle.value?.number, value = set ?? (param.range.lowerBound + param.range.upperBound) / 2
        var number = InspectorRow.Number(value, in: param.range, step: param.step ?? 0, words: { set == nil && $0 == value ? "Auto" : param.words($0) },
                                         move: { handle.move(.number($0)) }, settle: { handle.settle(.number($0)) })
        number.stepsFrom = param.range.lowerBound
        number.shownTimes = param.unit == "percent" ? 100 : 1
        return number
    }

    private func own(_ view: some View) -> InspectorRow.Control { .own(AnyView(view)) }
    private func hint(_ words: String) -> some View { Text(verbatim: words).font(.callout).foregroundStyle(.tertiary) }

    private static let colors: [InspectorRow.Choice.Option] = [
        .init("#FFFFFF", "White"), .init("#FFD60A", "Yellow"), .init("#32D74B", "Green"), .init("#64D2FF", "Blue"), .init("#FF375F", "Pink"), .init("#000000", "Black"),
    ]
}

/// The lines of an effect that writes many. The first ones show; the rest opens.
private struct LinesControl: View {
    private static let first = 4
    let lines: ParamHandle.Lines
    @State private var showsAll = false
    /// What the hand writes now. It becomes one change when the hand rests.
    @State private var typed: ClipsLine?

    var body: some View {
        let _ = RenderProbe.hit("clips.linesControl")
        VStack(alignment: .leading, spacing: 2) {
            // Not a live row: a tooltip that comes and goes with the pointer makes its field anew, and a person types in it.
            ForEach(showsAll ? lines.all : Array(lines.all.prefix(Self.first)), id: \.fromSec) { row($0) }
            if lines.all.count > Self.first {
                Button(showsAll ? "Show Fewer" : "Show All \(lines.all.count) Lines") { showsAll.toggle() }.buttonStyle(.link).font(.callout)
            }
            if lines.all.isEmpty { Text("It has no lines yet").font(.callout).foregroundStyle(.tertiary) }
        }
        .onSubmit(keep)
        .onDisappear(perform: keep)
        .task(id: typed) {
            guard typed != nil else { return }
            try? await Task.sleep(for: .milliseconds(1500))
            if !Task.isCancelled { keep() }
        }
    }

    private func row(_ line: ClipsLine) -> some View {
        let now = typed.flatMap { $0.fromSec == line.fromSec ? $0.text : nil }, words = now ?? line.text
        let heard = lines.own.contains { $0.fromSec == line.fromSec } ? lines.heard(line) : nil, isHidden = now == nil && line.text.isEmpty
        return CaptionLineRow(CaptionLine(time: ClipsTime.fine(line.fromSec), words: isHidden ? heard ?? "" : words, heard: isHidden ? nil : heard,
                                          isHidden: isHidden, name: "Line at \(ClipsTime.fine(line.fromSec))"),
                              actions: .init(go: { lines.go(line) }, write: { write($0, line) }, restore: { lines.write(nil, line) },
                                             hide: { lines.write($0 ? "" : nil, line) }))
    }

    private func write(_ text: String, _ line: ClipsLine) {
        if typed?.fromSec != line.fromSec { keep() }
        typed = ClipsLine(fromSec: line.fromSec, toSec: line.toSec, text: text)
    }

    private func keep() {
        guard let typed else { return }
        self.typed = nil
        if let line = lines.all.first(where: { $0.fromSec == typed.fromSec }), line.text != typed.text { lines.write(typed.text, line) }
    }
}

/// Three usual heights for one click, inside the part that no app covers. The picture takes every other place.
enum UsualHeight: String, CaseIterable, Identifiable {
    case top = "Top", middle = "Middle", bottom = "Bottom"
    var id: String { rawValue }
    var short: String { self == .middle ? "Mid" : self == .bottom ? "Low" : rawValue }
    var y: Double { switch self { case .top: 0.21; case .middle: 0.42; case .bottom: 0.61 } }

    static func of(_ place: ClipsPoint) -> UsualHeight? { allCases.first { abs($0.y - place.y) < 0.02 } }
}

private struct PlaceControl: View {
    let handle: ParamHandle
    private var place: ClipsPoint { handle.value?.place ?? .init(x: 0.5, y: 0.42) }

    var body: some View {
        let _ = RenderProbe.hit("clips.placeControl")
        GenSegmentedTabs(handle.param.label, items: UsualHeight.allCases.map { .init($0.id, $0.rawValue) },
                         selection: Binding(get: { UsualHeight.of(place)?.id ?? "" }, set: { if let next = UsualHeight(rawValue: $0) { handle.settle(.place(.init(x: place.x, y: next.y))) } }),
                         minSegmentWidth: 44, identifier: handle.param.id, fillsWidth: true)
            .instantTooltip("Or drag it on the picture")
    }
}

/// The time of an effect in steps of a tenth. The timeline does the large moves.
private struct SpanControl: View {
    let handle: ParamHandle
    private var times: ClipsTimes? { handle.value?.times }

    var body: some View {
        let _ = RenderProbe.hit("clips.spanControl")
        if let times {
            HStack(spacing: 6) {
                Text(verbatim: ClipsTime.fine(times.fromSec)).monospacedDigit()
                Stepper("Start", onIncrement: { by(0.1, 0) }, onDecrement: { by(-0.1, 0) }).labelsHidden()
                Text("to").foregroundStyle(.secondary)
                Text(verbatim: ClipsTime.fine(times.toSec)).monospacedDigit()
                Stepper("End", onIncrement: { by(0, 0.1) }, onDecrement: { by(0, -0.1) }).labelsHidden()
            }
            .font(.callout)
            .controlSize(.small)
        } else {
            Text("Drag its block on the timeline").font(.callout).foregroundStyle(.tertiary)
        }
    }

    private func by(_ start: Double, _ end: Double) {
        guard let times else { return }
        let from = max(0, times.fromSec + start), to = max(from + 0.1, times.toSec + end)
        handle.settle(.times(.init(fromSec: from, toSec: to)))
    }
}
