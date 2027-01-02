import SwiftUI

/// What stands at the right: one moment with its meter, every clue, or what a model wrote.
struct ReadoutInspector: View {
    @Bindable var model: ReadoutModel

    var body: some View {
        let _ = RenderProbe.hit("readout.inspector")
        VStack(spacing: 0) {
            if let data = model.data {
                Picker("What to show", selection: $model.tab) {
                    Text("Moment").tag(ReadoutModel.Tab.moment)
                    Text("Clues").tag(ReadoutModel.Tab.clues)
                    Text("Report").tag(ReadoutModel.Tab.report)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .accessibilityIdentifier("readout.tabs")
                Divider()
                pane(data)
            } else {
                EmptyState(symbol: "ruler", text: "Values and clues", detail: "They stand here as soon as a video is open.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    @ViewBuilder private func pane(_ data: ReadoutData) -> some View {
        Group {
            if data.isMeasured || model.tab == .clues {
                switch model.tab {
                case .moment: MomentPane(model: model, data: data)
                case .clues: CluesPane(model: model, clues: data.clues)
                case .report: ReportPane(model: model, data: data)
                }
            } else {
                EmptyState(symbol: "ruler", text: "Nothing is measured yet", detail: "The list of clues already says what can be looked for, and what research says of it.",
                           actionTitle: "Show the clues") { model.tab = .clues }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }
}

// MARK: - Small pieces

/// A part of a pane: a quiet title and what belongs to it. No box: the space above it is the border.
private struct PanePart<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(verbatim: title).font(.headline)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Text that wraps and can be copied.
private struct Words: View {
    let text: String
    var isQuiet = false

    var body: some View {
        Text(verbatim: text).foregroundStyle(isQuiet ? .secondary : .primary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A measured value. A press shows its place in the movie.
private struct ValueRow: View, Equatable {
    let row: ReadoutData.Row
    var isNamed = true
    let go: () -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool { a.row == b.row && a.isNamed == b.isNamed }

    var body: some View {
        Button(action: go) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if row.standsOut { Circle().fill(.orange).frame(width: 6, height: 6).accessibilityLabel("Stands out") }
                    Text(verbatim: isNamed ? row.title : "\(row.at), \(row.who)").foregroundStyle(isNamed ? .primary : .secondary).monospacedDigit()
                    Spacer(minLength: 8)
                    Text(verbatim: row.value).fontWeight(.medium).monospacedDigit().multilineTextAlignment(.trailing)
                }
                ForEach([row.quote.map { "“\($0)”" }, row.against, row.chance, row.error].compactMap { $0 }, id: \.self) { line in
                    Text(verbatim: line).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 4)
            .padding(.horizontal, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverRow())
        .padding(.horizontal, -8)
        .instantTooltip("Show \(row.at) in the video")
    }
}

/// What somebody wrote into the blanks, always under the name of the writer and apart from every measured value.
private struct JudgeText: View {
    let judge: ReadoutData.Blank
    let by: String?

    var body: some View {
        PanePart(title: "Written by \(by ?? "a model"), not measured") {
            if let description = judge.description { Words(text: description) }
            list("It rests on", judge.proofs)
            list("What speaks against it", judge.against)
            if let settles = judge.settles { Words(text: "What would settle it: \(settles)", isQuiet: true) }
            if let confidence = judge.confidence {
                Words(text: "The writer is \(Int((confidence * 100).rounded())) of 100 sure. Nobody has tested how often such a number is right.", isQuiet: true)
            }
        }
    }

    @ViewBuilder private func list(_ title: String, _ proofs: [ReadoutData.Blank.Proof]) -> some View {
        if !proofs.isEmpty {
            Text(verbatim: title).font(.subheadline.weight(.medium))
            ForEach(Array(proofs.enumerated()), id: \.offset) { _, proof in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: "•").foregroundStyle(.secondary).accessibilityHidden(true)
                    Words(text: proof.why)
                }
            }
        }
    }
}

// MARK: - One moment

private struct MomentPane: View {
    let model: ReadoutModel
    let data: ReadoutData

    var body: some View {
        let _ = RenderProbe.hit("readout.moment")
        if let moment = model.moment, let index = model.momentIndex {
            VStack(spacing: 0) {
                head(moment, index)
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 22) {
                        said(moment)
                        MeterPart(meter: moment.meter) { model.show(clue: $0) }
                        if !moment.questions.isEmpty { QuestionsPart(model: model, moment: moment) }
                        values(moment)
                        if !moment.marks.isEmpty { MarksPart(model: model, marks: moment.marks) }
                        if !moment.judge.isEmpty { JudgeText(judge: moment.judge, by: data.judgedBy) }
                    }
                    .padding(14)
                }
                // Another moment begins at its top.
                .id(moment.id)
            }
        } else {
            EmptyState(symbol: "text.bubble", text: "No moments to compare",
                       detail: "A moment is an answer or a turn of a speaker, so it needs the words and the number of speakers. The clues say what is missing.",
                       actionTitle: "Show the clues") { model.tab = .clues }
                .padding(14)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private func head(_ moment: ReadoutData.Moment, _ index: Int) -> some View {
        HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: "Moment \(index + 1) of \(model.moments.count)").font(.headline).monospacedDigit()
                HStack(spacing: 3) {
                    Text(verbatim: "\(moment.at),").monospacedDigit()
                    VoiceButton(model: model, voice: moment.voice, title: moment.speaker)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            IconButton(systemName: "play.fill", tooltip: "Play this moment") {
                model.play(moment: moment.id)
            }
            .disabled(model.player.file == nil)
            .accessibilityIdentifier("readout.playMoment")
            IconButton(systemName: "chevron.left", tooltip: "The moment before (⌘[)") { model.step(-1) }.disabled(!model.canStep(-1))
            IconButton(systemName: "chevron.right", tooltip: "The next moment (⌘])") { model.step(1) }.disabled(!model.canStep(1))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    @ViewBuilder private func said(_ moment: ReadoutData.Moment) -> some View {
        if moment.question != nil || moment.said != nil {
            VStack(alignment: .leading, spacing: 6) {
                if let question = moment.question { Words(text: question, isQuiet: true) }
                if let said = moment.said { Words(text: said) }
            }
        }
    }

    @ViewBuilder private func values(_ moment: ReadoutData.Moment) -> some View {
        let rows = model.rows(moment.rows)
        PanePart(title: "Values in this moment") {
            if rows.isEmpty {
                Words(text: "Nothing here stands apart from the other moments of this speaker.", isQuiet: true)
            } else {
                VStack(spacing: 2) { ForEach(rows) { row in ValueRow(row: row) { model.go(to: row.fromSec) }.equatable() } }
            }
        }
    }
}

/// The lie meter: a place on a scale with its range. The number stands alone nowhere, because a bare number reads like the
/// chance of a lie, which it is not.
private struct MeterPart: View {
    let meter: ReadoutData.Meter
    let show: (String) -> Void

    var body: some View {
        PanePart(title: "Lie meter") {
            Words(text: meter.title.prefix(1).uppercased() + meter.title.dropFirst())
            MeterScale(value: meter.value, low: meter.low, high: meter.high)
            ForEach(meter.lines, id: \.self) { Words(text: $0, isQuiet: true) }
            VStack(spacing: 2) {
                ForEach(meter.shares) { share in
                    Button { show(share.clue) } label: { ShareRow(share: share) }
                        .buttonStyle(.genHoverRow())
                        .instantTooltip("Show this clue with its research")
                }
            }
            .padding(.horizontal, -8)
            Words(text: meter.tested, isQuiet: true).font(.caption)
            Words(text: meter.means, isQuiet: true).font(.caption)
        }
    }
}

private struct ShareRow: View {
    let share: ReadoutData.Meter.Share

    private var symbol: String {
        switch share.leans {
        case .towards: "arrow.right"
        case .away: "arrow.left"
        case .nothing: share.counts ? "equal" : "minus"
        }
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol).font(.caption.weight(.semibold)).foregroundStyle(.secondary).frame(width: 14).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline) {
                    Text(verbatim: share.title).foregroundStyle(share.counts ? .primary : .secondary)
                    Spacer(minLength: 8)
                    Text(verbatim: share.says).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.trailing)
                }
                Text(verbatim: share.because).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 4)
        .padding(.horizontal, 8)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// From a truth at the left to a lie at the right. One colour on both sides: the colour passes no verdict.
struct MeterScale: View {
    let value: Double?
    let low: Double?
    let high: Double?

    private var spoken: String {
        guard let low, let high else { return "cannot say" }
        return "\(value.map { "\(Int($0)), " } ?? "")\(Int(low)) to \(Int(high)), where 50 says nothing"
    }

    var body: some View {
        VStack(spacing: 3) {
            Canvas { context, size in
                let middle = size.height / 2, x = { (value: Double) in 6 + CGFloat(value / 100) * (size.width - 12) }
                context.fill(Path(roundedRect: CGRect(x: x(0) - 3, y: middle - 3, width: x(100) - x(0) + 6, height: 6), cornerRadius: 3), with: .color(.secondary.opacity(0.22)))
                if let low, let high {
                    context.fill(Path(roundedRect: CGRect(x: x(low) - 3, y: middle - 3, width: x(high) - x(low) + 6, height: 6), cornerRadius: 3), with: .color(.accentColor.opacity(0.45)))
                }
                context.fill(Path(CGRect(x: x(50) - 0.75, y: 0, width: 1.5, height: size.height)), with: .color(.secondary))
                if let value { context.fill(Path(ellipseIn: CGRect(x: x(value) - 6, y: middle - 6, width: 12, height: 12)), with: .color(.accentColor)) }
            }
            .frame(height: 18)
            HStack {
                Text("more often in truths")
                Spacer()
                Text("says nothing")
                Spacer()
                Text("more often in lies")
            }
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Lie meter")
        .accessibilityValue(spoken)
    }
}

/// What only a person can know about a fair comparison. The meter stays shut until these are answered. An answered question
/// keeps its place, so the next one never slides under the pointer, and a wrong press can be made good.
private struct QuestionsPart: View {
    let model: ReadoutModel
    let moment: ReadoutData.Moment
    @State private var isOpen: Bool

    init(model: ReadoutModel, moment: ReadoutData.Moment) {
        self.model = model
        self.moment = moment
        _isOpen = State(initialValue: moment.questions.contains { $0.answer == nil })
    }

    private var answered: Int { moment.questions.count { $0.answer != nil } }

    var body: some View {
        GenDisclosure(isExpanded: $isOpen, minHeight: 24, identifier: "readout.questions", accessibilityTitle: "Is the comparison fair?") {
            VStack(alignment: .leading, spacing: 10) {
                Words(text: "Your answers hold for every moment of \(moment.speaker).", isQuiet: true)
                if moment.questions.contains(where: { $0.offered != nil }) {
                    Button("Agree with every answer of the model") { Task { await model.agreeWithAnswers(of: moment) } }
                        .buttonStyle(.kit(.tinted, hue: .play, size: .small))
                        .accessibilityIdentifier("readout.agreeAll")
                }
                ForEach(moment.questions) { question in
                    VStack(alignment: .leading, spacing: 5) {
                        Words(text: question.asks)
                        if question.answer != .yes { Words(text: question.because, isQuiet: true).font(.caption) }
                        HStack(spacing: 8) {
                            key("Yes", .yes, question)
                            key("No", .no, question)
                        }
                    }
                    .padding(.vertical, 3)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel(question.asks)
                }
            }
            .padding(.top, 6)
        } label: {
            HStack(alignment: .firstTextBaseline) {
                Text("Is the comparison fair?").font(.headline)
                Spacer(minLength: 8)
                Text(verbatim: "\(answered) of \(moment.questions.count) answered").font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }
    }

    private func key(_ title: String, _ answer: ReadoutData.Question.Answer, _ question: ReadoutData.Question) -> some View {
        let isChosen = question.answer == answer
        return Button { Task { await model.answer(question.id, answer.rawValue, of: moment) } } label: {
            if isChosen { Label(title, systemImage: "checkmark") } else { Text(verbatim: title) }
        }
        .buttonStyle(.kit(isChosen ? .tinted : .soft, hue: isChosen ? .play : .neutral, size: .small))
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

private struct MarksPart: View {
    let model: ReadoutModel
    let marks: [ReadoutData.Mark]

    var body: some View {
        PanePart(title: "Marked words") {
            ForEach(marks) { mark in
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(Array(mark.quotes.enumerated()), id: \.offset) { _, quote in Words(text: "“\(quote.quote)” (\(quote.at))") }
                    Words(text: mark.asks, isQuiet: true).font(.caption)
                    Words(text: "Marked by \(mark.by)\(mark.source.map { ", source: \($0)" } ?? "")", isQuiet: true).font(.caption)
                    HStack(spacing: 8) {
                        switch mark.agreed {
                        case true?: Label("You agreed", systemImage: "checkmark").foregroundStyle(.secondary)
                        case false?: Label("You did not agree", systemImage: "xmark").foregroundStyle(.secondary)
                        case nil: EmptyView()
                        }
                        if mark.agreed != true { Button("Agree") { Task { await model.agree(true, with: mark.id) } } }
                        if mark.agreed != false { Button("Do not agree") { Task { await model.agree(false, with: mark.id) } } }
                    }
                    .font(.callout)
                    .buttonStyle(.kit(.soft, size: .small))
                }
                .padding(.vertical, 3)
            }
        }
    }
}

// MARK: - The clues

private struct CluesPane: View {
    @Bindable var model: ReadoutModel
    let clues: [ReadoutData.Clue]
    @State private var search = ""
    /// The signs that nobody can measure here are many, so they wait behind their title.
    @State private var closed: Set<ReadoutData.Clue.State> = [.card]

    private static func title(_ state: ReadoutData.Clue.State) -> String {
        switch state {
        case .read: "Read in this video"
        case .nothing: "Looked for, and nothing found"
        case .missing: "Needs something first"
        case .reader: "Only a reader can find these"
        case .card: "Known signs that are not measured"
        }
    }

    private var found: [ReadoutData.Clue] {
        let words = search.trimmingCharacters(in: .whitespaces)
        guard !words.isEmpty else { return clues }
        return clues.filter { clue in
            [clue.title, clue.shows, clue.belief?.says ?? ""].contains { $0.localizedStandardContains(words) }
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("readout.clues")
        VStack(spacing: 0) {
            TextField("Find a clue", text: $search)
                .textFieldStyle(.roundedBorder)
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .accessibilityIdentifier("readout.findClue")
            Divider()
            let found = found
            if found.isEmpty {
                EmptyState(symbol: "magnifyingglass", text: "No clue has these words", actionTitle: "Show all clues") { search = "" }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollViewReader { scroll in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(ReadoutData.Clue.State.allCases, id: \.self) { state in
                                let mine = found.filter { $0.state == state }
                                if !mine.isEmpty { group(state, mine) }
                            }
                        }
                        .padding(.vertical, 6)
                    }
                    .onChange(of: model.openClues, initial: true) { old, new in
                        guard let asked = new.subtracting(old).first ?? (old == new ? nil : new.first), let clue = clues.first(where: { $0.id == asked }) else { return }
                        closed.remove(clue.state)
                        DispatchQueue.main.async { scroll.scrollTo(asked, anchor: .top) }
                    }
                }
            }
        }
    }

    @ViewBuilder private func group(_ state: ReadoutData.Clue.State, _ mine: [ReadoutData.Clue]) -> some View {
        let isOpen = Binding(get: { !closed.contains(state) || !search.isEmpty }, set: { if $0 { closed.remove(state) } else { closed.insert(state) } })
        GenDisclosure(isExpanded: isOpen, minHeight: 28, identifier: "readout.clues.\(state.rawValue)", accessibilityTitle: Self.title(state)) {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(mine) { clue in
                    ClueRow(clue: clue, rows: model.rows(clue.rows), by: model.data?.judgedBy, isOpen: model.openClues.contains(clue.id)) { open in
                        if open { model.openClues.insert(clue.id) } else { model.openClues.remove(clue.id) }
                    } go: { model.go(to: $0) }
                        .equatable()
                        .id(clue.id)
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(verbatim: Self.title(state)).font(.subheadline.weight(.semibold))
                Spacer(minLength: 4)
                Text(verbatim: "\(mine.count)").font(.caption).foregroundStyle(.secondary).monospacedDigit()
            }
        }
        .padding(.horizontal, 8)
        .padding(.top, 4)
    }
}

/// One clue: what it found here, and behind a press all that research says of it.
private struct ClueRow: View, Equatable {
    let clue: ReadoutData.Clue
    let rows: [ReadoutData.Row]
    let by: String?
    let isOpen: Bool
    let set: (Bool) -> Void
    let go: (Double) -> Void

    nonisolated static func == (a: Self, b: Self) -> Bool { a.isOpen == b.isOpen && a.clue == b.clue && a.rows == b.rows && a.by == b.by }

    private var summary: String {
        if let because = clue.because { return because }
        guard !rows.isEmpty else { return "the research says: \(clue.strength) evidence" }
        let count = rows.count == 1 ? "1 value" : "\(rows.count) values"
        return clue.standOut == 0 ? "\(count), none stands out" : "\(count), \(clue.standOut) \(clue.standOut == 1 ? "stands" : "stand") out"
    }

    var body: some View {
        GenDisclosure(isExpanded: Binding(get: { isOpen }, set: set), minHeight: 38, identifier: "readout.clue.\(clue.id)", accessibilityTitle: clue.title) {
            more.padding(.leading, 20).padding(.trailing, 6).padding(.top, 4).padding(.bottom, 16)
        } label: {
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: clue.title)
                Text(verbatim: summary).font(.caption).foregroundStyle(.secondary).lineLimit(isOpen ? nil : 2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 3)
        }
    }

    private var more: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !rows.isEmpty {
                VStack(spacing: 2) { ForEach(rows) { row in ValueRow(row: row, isNamed: false) { go(row.fromSec) }.equatable() } }
            }
            if !clue.judge.isEmpty { JudgeText(judge: clue.judge, by: by) }
            part("What it shows", clue.shows)
            part("What it does not show", clue.showsNot)
            part("How strong the evidence is", clue.evidence)
            if let belief = clue.belief {
                part("What people believe", belief.says)
                part("What is true of it", belief.truth)
            }
            if !clue.usualCauses.isEmpty { part("Everyday causes", clue.usualCauses.joined(separator: "; ")) }
            ForEach(clue.rules, id: \.detector) { rule in
                part("How it is measured", rule.say)
                part("How often that is right", rule.proof.joined(separator: " "))
            }
            if !clue.sources.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Where that was read").font(.subheadline.weight(.medium))
                    ForEach(clue.sources, id: \.url) { SourceRow(source: $0) }
                }
            }
        }
        .font(.callout)
    }

    private func part(_ title: String, _ words: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: title).font(.subheadline.weight(.medium))
            Words(text: words, isQuiet: true)
        }
    }
}

private struct SourceRow: View {
    let source: ReadoutData.Clue.Source

    private var read: String {
        switch source.read {
        case "full": "read in full"
        case "part": "read in part"
        default: "only the abstract was read"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Button { if let url = URL(string: source.url) { NSWorkspace.shared.open(url) } } label: {
                Text(verbatim: "\(source.title) ↗").multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip(source.url)
            .accessibilityAddTraits(.isLink)
            Words(text: "\(source.authors), \(source.year), \(read)", isQuiet: true).font(.caption)
            ForEach(Array(source.quotes.enumerated()), id: \.offset) { _, quote in
                Words(text: "“\(quote.quote)” (\(quote.where))", isQuiet: true).font(.caption)
            }
        }
    }
}

// MARK: - The report

private struct ReportPane: View {
    let model: ReadoutModel
    let data: ReadoutData

    var body: some View {
        let _ = RenderProbe.hit("readout.report")
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if data.judge.isEmpty {
                    PanePart(title: "A model can describe it") {
                        Words(text: "It gets the values and the words, and no picture and no sound. It fills in empty fields: a description, its proofs, what speaks against it. It cannot change a value or the meter.", isQuiet: true)
                        ask("Ask a model")
                        Words(text: "It uses an account of yours, and you are asked before the first time.", isQuiet: true).font(.caption)
                    }
                } else {
                    JudgeText(judge: data.judge, by: data.judgedBy)
                    ask("Ask a model again")
                }
                if !data.refused.isEmpty { refused }
                PanePart(title: "Take it with you") {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Button("Make the report") { Task { await model.makeReport() } }.accessibilityIdentifier("readout.report")
                            Button("Make a file for your own model") { Task { await model.makeJudgeFile() } }
                                .instantTooltip("One JSON file with the moments, the values, the research and empty fields that the model fills in")
                                .accessibilityIdentifier("readout.judge")
                        }
                        Button("Make the film") { Task { await model.makeFilm() } }
                            .instantTooltip("The video beside its curves, and the moments that stand out once more with their values. It opens in the recorder, where you change it and export it")
                            .accessibilityIdentifier("readout.film")
                    }
                    .buttonStyle(.kit(.soft))
                    .disabled(model.isWriting)
                    if model.isWriting { PulsingDots(color: .secondary).accessibilityLabel("The files are being written") }
                    if model.keptFilm { Words(text: "The last film may have changes of yours, so it is kept under another name.", isQuiet: true).font(.caption) }
                    ForEach(model.written, id: \.self) { PathLabel(path: $0, title: ($0 as NSString).lastPathComponent, color: .secondary) }
                }
            }
            .padding(14)
        }
    }

    private func ask(_ title: String) -> some View {
        Button(title) { Task { await model.begin(.conclude) } }
            .buttonStyle(.kit(.tinted, hue: .ask))
            .disabled(model.isRunning)
            .accessibilityIdentifier("readout.ask")
    }

    private var refused: some View {
        PanePart(title: "Refused") {
            Words(text: "These fields were written and not taken, each with the reason.", isQuiet: true)
            ForEach(Array(data.refused.enumerated()), id: \.offset) { _, one in
                VStack(alignment: .leading, spacing: 2) {
                    Words(text: one.place).font(.callout.weight(.medium))
                    ForEach(one.because, id: \.self) { Words(text: $0, isQuiet: true).font(.caption) }
                }
            }
        }
    }
}
