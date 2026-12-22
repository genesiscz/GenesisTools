import AppKit
import SwiftUI

/// One review row (`meeting.rows`), the one row of the Items tab for questions and suggestions alike (R9, R12, R17).
/// Open, it reads as points (who, what was said, when, what it asks, what it settles, why), offers its choices with
/// the engine's confidence (R49), and opens its editor on Return or a double click (R11, R45). Decided, it folds to one
/// line: its text, then a short status ("Rejected by an agent", R16, R35), with "Revert and edit". A click unfolds it
/// with the whole reason, who decided it and when (U14). While its Moment plays, its header carries its own timeline (R25).
///
/// The row is a value (`Equatable`, `.equatable()` in the list): the list hands in what it shows (selected, editing,
/// busy, the player's state for its Moments, its draft), and a click, a hover or a play re-runs only the rows it
/// changes. `detail` and `player` are for the actions and are left out of `==`.
struct ReviewRowView: View, Equatable {
    let row: ReviewRow
    let detail: MeetingDetailModel
    // lint-rules-ignore: follows `play`, the player's state for this row's Moments, which `==` compares; the player itself only runs the actions
    let player: MomentPlayer?
    /// The player's state for this row's Moments (`MomentPlay.of`, computed by the list).
    var play: MomentPlay = .none
    var selected = false
    var editing = false
    var busy = false
    /// The entry that decided this row while its editor held a draft (G47, G48).
    var meanwhile: JournalEntry?
    var choiceKeys = true
    /// The row's draft in its editor, for "Use mine instead".
    var draft: String?
    /// "Something else…" or "Two voices…" of the answers' More menu, a popover on that menu.
    @State private var morePopover: MorePopover?

    enum MorePopover: String, Identifiable {
        case comment, voices
        var id: String { rawValue }
    }
    /// The row is in `detail.changingRows`: its answer is being changed.
    var changingAnswer = false
    /// Which of `foldedShapes` a folded row draws (`foldedFit`, from the list's width).
    var foldedFit = 0
    /// How suggested, confirmed and rejected differ (`meetings.rows.stateLook`), read once here for the row's chips.
    @AppStorage(MeetingsPreferences.Rows.stateLook.key) private var stateLook = MeetingsPreferences.Rows.stateLook.defaultValue
    /// This window just decided the row and it still keeps its place (G33): its choices stay in the same slot until
    /// the reader scrolls, so another choice can change the answer without opening a separate editor.
    var held = false
    /// A decided row the reader unfolded (`MeetingDetailModel.unfoldedRows`, U14): the open layout, its whole reason,
    /// who decided it and when.
    var unfolded = false
    /// A question that asks who speaks (`ItemsProjection.speakerQuestions`): it offers "Somebody else…", "Something
    /// else…" and "Two voices…". Passed in, so no row searches the record's items in its body.
    var asksSpeaker = false
    /// A speaker question's people whose choice score is a voice cosine (`ItemsProjection.voicePeople`): their chips
    /// read "0.63" as the question's text does, never "63 %".
    var voicePeople: Set<String> = []
    /// The rows its "It settles" line names, in words (`ItemsProjection.references`).
    var references: [ItemsProjection.Reference] = []
    /// The list selects and focuses itself immediately, while the title still listens for a second click.
    var selectRow: (() -> Void)? = nil
    @Environment(\.kitLook) private var look
    @AppStorage(MeetingsPreferences.Playback.animateActivity.key) private var animateActivity =
        MeetingsPreferences.Playback.animateActivity.defaultValue
    @GenReduceMotion private var reduceMotion

    /// A question draws in the ask hue (not in the classic look).
    private var asks: Bool { row.isQuestion && look != .classic }

    /// An answered question whose answer is being changed: its choices show, its earlier answer confirmed among them.
    private var changing: Bool { !row.isOpen && changingAnswer }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.selected == rhs.selected && lhs.editing == rhs.editing && lhs.busy == rhs.busy
            && lhs.meanwhile == rhs.meanwhile && lhs.choiceKeys == rhs.choiceKeys && lhs.held == rhs.held
            && lhs.play == rhs.play && lhs.draft == rhs.draft && lhs.changingAnswer == rhs.changingAnswer
            && lhs.foldedFit == rhs.foldedFit && lhs.player === rhs.player && lhs.asksSpeaker == rhs.asksSpeaker
            && lhs.voicePeople == rhs.voicePeople && lhs.references == rhs.references && lhs.unfolded == rhs.unfolded
    }

    /// A decided row shown in its open layout because the reader unfolded it.
    private var showsUnfolded: Bool { unfolded && !row.isOpen }

    /// Every Moment the row offers to play: its own, the times in its text, and the transcript lines it comes from.
    static func targets(_ row: ReviewRow) -> [MomentTarget] {
        var targets = [row.target]
        for part in row.parts {
            switch part {
            case .asks(let pieces), .reason(let pieces): targets += pieces.compactMap(\.target)
            default: break
            }
        }
        for source in shownSources(row) {
            if case .line(let at, _, _) = source { targets.append(.time(at.sec)) }
        }
        return targets
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if row.isOpen || editing || meanwhile != nil || held || changing || showsUnfolded {
                open
            } else {
                folded
                if row.isQuestion { QuestionEvidence(row: row, detail: detail, expanded: false) }
            }
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
        .liveRow(selected: selected)
        .background {
            RoundedRectangle(cornerRadius: 5)
                .fill(Color.accentColor.opacity(0.07))
                .overlay(alignment: .leading) {
                    Capsule().fill(Color.accentColor.opacity(0.65)).frame(width: 2)
                }
                .opacity(play.phase == .playing ? 1 : 0)
                .animation(animateActivity && !reduceMotion ? .easeOut(duration: 0.16) : nil, value: play.phase == .playing)
                .allowsHitTesting(false)
        }
        .accessibilityElement(children: editing ? .contain : .combine)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityActions { actions }
        .accessibilityIdentifier("meetings.row.\(row.id)")
    }

    // MARK: Open

    private var open: some View {
        VStack(alignment: .leading, spacing: 6) {
            headerLine
            Group {
                title
                ForEach(Array(Self.shownParts(row).enumerated()), id: \.offset) { _, part in
                    partLine(part)
                }
                if let voice = row.voice { voiceLine(voice) }
            }
            .opacity(row.isOpen || editing ? 1 : 0.6)
            if let meanwhile {
                HStack(spacing: 8) {
                    Label("Decided meanwhile by \(MeetingsWords.actor(meanwhile.actor, ruleNames: detail.window?.ruleNames ?? [:])): \(MeetingsWords.entryAction(meanwhile, label: detail.rowName))",
                          systemImage: "person.2.badge.gearshape")
                        .font(.system(size: 12)).foregroundStyle(KitPalette.modified)
                    if let action = MeetingDetailModel.draftDecision(draft, on: row) {
                        GhostButton("Use mine instead", symbol: "arrow.uturn.forward",
                                    tooltip: "Take their decision back for this row and save what you typed") { detail.useMine(action, on: row) }
                    }
                }
            }
            if editing {
                if detail.editingQuestion == row.id {
                    QuestionWordingEditor(row: row, detail: detail)
                } else {
                    RowEditor(row: row, detail: detail, asksSpeaker: asksSpeaker)
                }
            } else if row.isOpen || held {
                choices
            } else if changing {
                VStack(alignment: .leading, spacing: 6) {
                    choices
                    GhostButton("Keep \(row.answer ?? "the answer")", symbol: "arrow.uturn.backward",
                                tooltip: "Leave the answer as it is") { detail.keepAnswer(row) }
                }
            } else {
                decidedDetail
            }
            // The answers come first (genesiscz.md 5): the lines the question decides follow them, folded to three, so
            // Q1's 16 lines no longer pushed every answer below the window.
            if row.isQuestion { QuestionEvidence(row: row, detail: detail, expanded: true, speaker: Self.who(row)) }
            if let comment = row.comment { Text(comment).font(.caption).foregroundStyle(.secondary).textSelection(.enabled) }
            if !Self.shownSources(row).isEmpty { sources }
        }
    }

    private var headerLine: some View {
        HStack(spacing: 6) {
            if showsUnfolded {
                IconButton(systemName: "chevron.down", tooltip: "Fold this row to one line") { detail.toggleUnfolded(row.id) }
                    .accessibilityLabel("Fold \(row.label)")
                    .frameProbe("meetings.row.\(row.id).fold")
            }
            Text(verbatim: row.label).font(.system(size: 11, weight: .semibold).monospacedDigit())
                .lineLimit(1).fixedSize()
                .foregroundStyle(asks ? AnyShapeStyle(KitHue.ask.ink) : AnyShapeStyle(.primary))
                .padding(.horizontal, 5).padding(.vertical, 1)
                .background(asks ? KitHue.ask.ink.opacity(0.18) : Color.secondary.opacity(0.15), in: RoundedRectangle(cornerRadius: 4))
                .instantTooltip(row.questionPriority ?? "")
            // The label, the kind and the score never break: the playing bar takes only the room they leave. Beside it at
            // 900 pt "Question" broke into "Questi" and "on", then "Q15" into "Q1" and "5", then "30 %".
            Text(verbatim: row.kindWord).font(.system(size: 11, weight: .semibold))
                .foregroundStyle(asks ? AnyShapeStyle(KitHue.ask.ink) : AnyShapeStyle(.secondary))
                .lineLimit(1).fixedSize()
            if let player {
                MomentButton(player: player, meeting: detail.id, target: row.target, label: row.whenText, source: .row,
                             shown: play.button(row.target))
            }
            // The score says what it is. The priority number is not drawn: the list is already in priority order, and at
            // 900 pt it broke one syllable per line down the card.
            if row.isOpen, row.isVoiceModel {
                // A name the voice model gave carries its mark and cosine, never a percent "sure" (P7, ux 12a).
                VoiceModelMark(score: row.confidence).lineLimit(1).fixedSize()
            } else if let confidence = MeetingsWords.confidence(row.confidence), row.isOpen {
                Text(verbatim: "\(confidence) sure").font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
                    .lineLimit(1).fixedSize()
            }
            if let player, let span = playingSpan() {
                // R25, G-ROW-1: the playing row's own timeline takes the header's free room, so the row keeps its height.
                PlayingBarSlot(span: span, player: player, meeting: detail.id)
                    .padding(.horizontal, 6)
            } else {
                Spacer(minLength: 6)
            }
            if busy { ProgressView().controlSize(.small) }
            IconButton(systemName: "clock.arrow.circlepath", tooltip: "This row's history: who decided what, and Undo") {
                detail.openHistory(item: row.id)
            }
            .accessibilityLabel("History of \(row.label)")
        }
    }


    /// The span of this row's Moment while it is the one on top of the player (R25).
    private func playingSpan() -> ZoomSpan? {
        guard let top = play.top, top.target == row.target else { return nil }
        return TimelineDock.span(of: top)
    }

    /// The row's title; a double click edits it in place (R45: "OMP" → "EMP" right there).
    @ViewBuilder
    private var title: some View {
        if !row.isQuestion {
            Text(verbatim: row.what).font(.system(size: 13)).fixedSize(horizontal: false, vertical: true)
                .onTapGesture(count: 2) { if row.edit != "none" { detail.edit(row) } }
                .simultaneousGesture(TapGesture().onEnded { selectTitle() })
                .instantTooltip(row.edit == "none" ? "" : "Double-click to edit")
                .frameProbe("meetings.row.\(row.id).title")
        }
    }

    private func selectTitle() {
        if let selectRow { selectRow() } else { detail.selectedRow = row.id }
    }

    @ViewBuilder
    private func partLine(_ part: RowPart) -> some View {
        switch part {
        case .who(let text):
            if row.isQuestion || !Self.whoRepeatsTitle(text, title: row.what, when: row.whenText) {
                bullet("person", Text(verbatim: text))
            }
        case .said(let text, let speaker, let context):
            // The line above already names the speaker: the same name before the quote said it twice.
            if !row.isQuestion { bullet("quote.opening", saidText(text, speaker: speaker == Self.who(row) ? nil : speaker, context: context)) }
        case .when:
            EmptyView() // the header's MomentButton is the row's time (R13)
        case .asks(let pieces):
            pieceLine(pieces, symbol: "questionmark.bubble", size: 13, weight: row.isQuestion ? .medium : .regular,
                      glyph: asks ? KitHue.ask.ink : nil)
                .onTapGesture(count: 2) { if row.isQuestion { detail.editQuestion(row) } }
                .simultaneousGesture(TapGesture().onEnded { selectTitle() })
                .instantTooltip(row.isQuestion ? "Double-click to edit the question wording" : "")
        case .settles(let text, let items):
            settlesLine(text, items: items)
        case .reason(let pieces):
            // The reason reads in full (G21): no line limit.
            pieceLine(pieces, symbol: "lightbulb", size: 11.5, secondary: true)
        case .other:
            EmptyView()
        }
    }

    private func bullet(_ symbol: String, _ text: Text) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol).font(.system(size: 10)).foregroundStyle(.tertiary).frame(width: 14).accessibilityHidden(true)
            text.font(.system(size: 12.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }

    /// The parts a row draws. A row with a voice line leaves out the labeler's sentence about the same voice ("Sounds
    /// like …", `labelerReasonSentence` in src/meetings/lib/reason-words.ts): the voice line says it, with the samples.
    static func shownParts(_ row: ReviewRow) -> [RowPart] {
        guard row.voice != nil else { return row.parts }
        return row.parts.filter { part in
            guard case .reason(let pieces) = part else { return true }
            return !pieces.map(\.text).joined().hasPrefix(voiceLead)
        }
    }

    private static let voiceLead = "Sounds like "

    /// The voice line's words around its sample count, which is a button (U13).
    struct VoiceWords: Equatable {
        /// "Sounds like Alice: 0.61 match (next Bob 0.40). Compared with"
        let lead: String
        /// "6 saved samples"; empty when the library holds none.
        let samples: String
        /// "from 2 meetings."
        let tail: String
    }

    /// "Sounds like <person>: 0.61 match (next <next> 0.40). Compared with 6 saved samples from 2 meetings." A cosine
    /// reads as "0.61", never as a percent: it is no probability (U13).
    static func voiceWords(person: String, score: Double, next: (person: String, score: Double)?, samples: Int,
                           meetings: Int) -> VoiceWords {
        let nearest = next.map { " (next \($0.person) \(VoiceScore.text($0.score)))" } ?? ""
        let sounds = "\(voiceLead)\(person): \(VoiceScore.text(score)) match\(nearest)."
        guard samples > 0 else { return VoiceWords(lead: sounds, samples: "", tail: "") }
        return VoiceWords(lead: "\(sounds) Compared with", samples: Plural.count(samples, "saved sample"),
                          tail: "from \(Plural.count(meetings, "meeting")).")
    }

    /// U13: whom the line sounds like, the cosine, the next closest voice and the saved samples it was compared with.
    /// The sample count opens the Voices pane on that person.
    private func voiceLine(_ voice: RowVoice) -> some View {
        let words = Self.voiceWords(person: voice.person, score: voice.score,
                                    next: voice.next.map { (person: $0.person, score: $0.score) },
                                    samples: voice.samples.count, meetings: voice.samples.meetings)
        let size: CGFloat = 11.5
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "waveform").font(.system(size: 10)).foregroundStyle(.tertiary).frame(width: 14).accessibilityHidden(true)
            WrapLayout(spacing: 0, lineSpacing: 2) {
                ForEach(Array(Self.flow([TextPiece(text: words.lead + " ")]).enumerated()), id: \.offset) { _, token in
                    Text(verbatim: token.piece.text).font(.system(size: size)).foregroundStyle(.secondary)
                        .padding(.trailing, token.spaceAfter ? size * Self.wordSpace : 0)
                }
                if !words.samples.isEmpty {
                    LiveButton(tooltip: "Open the Voices pane on \(voice.person): the saved samples this line was compared with",
                               pressable: true, action: { detail.showVoices(of: voice.person) }) {
                        Text(verbatim: words.samples).font(.system(size: size)).foregroundStyle(Color.accentColor)
                    }
                    .accessibilityLabel("\(words.samples) of \(voice.person): open the Voices pane")
                    .frameProbe("meetings.row.\(row.id).samples")
                    .padding(.trailing, size * Self.wordSpace)
                    ForEach(Array(Self.flow([TextPiece(text: words.tail)]).enumerated()), id: \.offset) { _, token in
                        Text(verbatim: token.piece.text).font(.system(size: size)).foregroundStyle(.secondary)
                            .padding(.trailing, token.spaceAfter ? size * Self.wordSpace : 0)
                    }
                }
            }
        }
    }

    /// An unfolded decided row (U14): what it was decided as, who decided it and when, "Revert and edit", and the whole
    /// reason as a paragraph.
    private var decidedDetail: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                decidedMark
                if let answer = Self.foldedAnswer(row) {
                    Text(verbatim: "→ \(answer)").font(.system(size: 12.5, weight: .semibold))
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(verbatim: Self.decidedByAndWhen(row)).font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
                revertButton(words: true)
            }
            if let reason = row.decision?.reason, !reason.isEmpty {
                Text(verbatim: reason).font(.system(size: 12)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.leading, 22)
                    .frameProbe("meetings.row.\(row.id).why")
            }
        }
    }

    private func saidText(_ text: String, speaker: String?, context: RowPart.Heard?) -> Text {
        let who = speaker.map { Text(verbatim: "\($0): ").fontWeight(.semibold) } ?? Text(verbatim: "")
        guard let context else { return who + Text(verbatim: "“\(text)”") }
        return who + Text(verbatim: "“\(context.lead)") + Text(verbatim: context.heard).bold().foregroundColor(.primary)
            + Text(verbatim: "\(context.rest)”")
    }

    /// Text with its times as MomentButtons (R17): a time in a question pushes on the context stack (R38). The text
    /// between two times flows word by word, so a time sits inside its sentence instead of starting a line of its own.
    private func pieceLine(_ pieces: [TextPiece], symbol: String, size: CGFloat, weight: Font.Weight = .regular,
                           secondary: Bool = false, glyph: Color? = nil) -> some View {
        let font = Font.system(size: size, weight: weight)
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: symbol).font(.system(size: glyph == nil ? 10 : 11, weight: glyph == nil ? .regular : .semibold))
                .foregroundStyle(glyph.map { AnyShapeStyle($0) } ?? AnyShapeStyle(.tertiary)).frame(width: 14).accessibilityHidden(true)
            WrapLayout(spacing: 0, lineSpacing: 2) {
                ForEach(Array(Self.units(Self.flow(pieces)).enumerated()), id: \.offset) { _, unit in
                    HStack(spacing: 0) {
                        ForEach(Array(unit.enumerated()), id: \.offset) { index, token in
                            if let target = token.piece.target, let player {
                                // Room only toward a word. Toward "(" or ";" the pill gives up most of its own inner room:
                                // its ground is faint, so that room read as a space ("( 1:49:48 ; the answer").
                                MomentButton(player: player, meeting: detail.id, target: target, label: token.piece.text, source: .questionTime,
                                             shown: play.button(target))
                                    .padding(.leading, index == 0 ? 2 : -Self.pillGive)
                                    .padding(.trailing, index == unit.count - 1 ? 2 : -Self.pillGive)
                            } else if let url = Self.link(token.piece) {
                                Link(token.piece.text, destination: url).font(font)
                            } else {
                                Text(verbatim: token.piece.text).font(font).foregroundStyle(secondary ? .secondary : .primary)
                            }
                        }
                    }
                    .padding(.trailing, unit.last?.spaceAfter == true ? size * Self.wordSpace : 0)
                }
            }
        }
    }

    /// One layout item of a flowing sentence: a word, a time or a link, and whether a space follows it.
    struct FlowToken: Equatable {
        let piece: TextPiece
        let spaceAfter: Bool
    }

    /// A word space as a part of the font size (the system font's space is about a quarter em).
    private static let wordSpace: CGFloat = 0.25

    /// How much of a time pill's inner side room (6 pt) a mark that touches it takes.
    private static let pillGive: CGFloat = 4

    /// The items between two spaces, which stay on one line as a word does: "(" keeps the time after it, and a time
    /// keeps the ";" after it. A line breaks only where the text has a space.
    static func units(_ tokens: [FlowToken]) -> [[FlowToken]] {
        var units: [[FlowToken]] = []
        var open = false
        for token in tokens {
            if open { units[units.count - 1].append(token) } else { units.append([token]) }
            open = !token.spaceAfter
        }
        return units
    }

    /// The pieces as layout items: plain text splits into its words, a time or a link stays whole. A space in the text
    /// becomes the trailing room of the item before it, so a line never starts with one.
    static func flow(_ pieces: [TextPiece]) -> [FlowToken] {
        var tokens: [FlowToken] = []
        for piece in pieces {
            let isPlain = piece.target == nil && piece.url == nil && piece.document == nil
            guard isPlain else {
                tokens.append(FlowToken(piece: piece, spaceAfter: false))
                continue
            }
            if piece.text.first?.isWhitespace == true, let last = tokens.indices.last {
                tokens[last] = FlowToken(piece: tokens[last].piece, spaceAfter: true)
            }
            let words = piece.text.split(whereSeparator: \.isWhitespace)
            for (index, word) in words.enumerated() {
                let isLast = index == words.count - 1
                tokens.append(FlowToken(piece: TextPiece(text: String(word)),
                                        spaceAfter: !isLast || piece.text.last?.isWhitespace == true))
            }
        }
        return tokens
    }

    private static func link(_ piece: TextPiece) -> URL? {
        if let url = piece.url { return URL(string: url) }
        if let document = piece.document { return URL(fileURLWithPath: document.path) }
        return nil
    }

    /// The answers a question card keeps out of the first row (window audit H4): "None of these" and "Several voices"
    /// are rare, so they sit in the More menu with "Two voices…" and "Something else…". A rare one the engine suggests
    /// or an answer already given stays a button, so the state is never hidden.
    static let rareRoles: Set<String> = ["none", "split"]

    /// The choices as buttons, each with its number key (G23) and the engine's confidence in secondary digits (R49): the
    /// names first in the engine's order, then "Somebody else…" and More, and Skip last, set apart. The number keys keep
    /// the engine's order of all choices, also those in More, whose items name their key.
    private var choices: some View {
        let numbered = Array(row.choices.enumerated())
        let inMore = numbered.filter { Self.rareRoles.contains($0.element.role) && DecisionState.of($0.element, in: row) == .plain }
        let skip = numbered.first { $0.element.role == "skip" }
        let shown = numbered.filter { item in item.element.role != "skip" && !inMore.contains { $0.offset == item.offset } }
        let speakerQuestion = row.isQuestion && asksSpeaker
        return HStack(alignment: .top, spacing: 12) {
            WrapLayout(spacing: 6, lineSpacing: 6) {
                ForEach(shown, id: \.element.id) { index, choice in choiceButton(choice, index: index) }
                if speakerQuestion {
                    GhostButton("Somebody else…", symbol: "person.crop.circle.badge.questionmark", tooltip: "Search for the person") { detail.edit(row) }
                }
                // A speaker question has its "Somebody else…" above; a second one beside it did the same thing.
                if row.edit != "none", !speakerQuestion {
                    GhostButton(row.choices.contains { $0.role == "split" } ? "Somebody else…" : Self.editWord(row.edit), symbol: "pencil", tooltip: "Type your own \(Self.editWord(row.edit).lowercased()) (Return)") {
                        detail.edit(row)
                    }
                    .disabled(busy)
                }
                if !inMore.isEmpty || speakerQuestion {
                    moreMenu(inMore, speakerQuestion: speakerQuestion)
                }
            }
            if let skip {
                Spacer(minLength: 0)
                choiceButton(skip.element, index: skip.offset)
            }
        }
    }

    private func choiceButton(_ choice: RowChoice, index: Int) -> some View {
        ChoiceButton(choice: choice, state: DecisionState.of(choice, in: row), stateLook: stateLook,
                     cosine: row.scoresByVoice(choice, voicePeople: voicePeople),
                     number: choiceKeys && selected && index < 9 ? index + 1 : nil, enabled: !busy) {
            detail.choose(choice, on: row)
        }
    }

    /// "More ▾": the rare answers with their number keys, and for a speaker question "Two voices…" and "Something
    /// else…", which open their editor as a popover on this button.
    private func moreMenu(_ rare: [(offset: Int, element: RowChoice)], speakerQuestion: Bool) -> some View {
        MenuButton(style: .genHoverPlain(), items: {
            var items: [MenuButtonItem] = rare.map { index, choice in
                let key = choiceKeys && index < 9 ? "  (\(index + 1))" : ""
                return .action(choice.label + key, enabled: !busy) { detail.choose(choice, on: row) }
            }
            if speakerQuestion {
                if !items.isEmpty { items.append(.divider) }
                items.append(.action("Two voices…", enabled: !busy) { morePopover = .voices })
                items.append(.action("Something else…") { morePopover = .comment })
            }
            return items
        }) {
            HStack(spacing: 4) {
                Text("More").font(.system(size: 12))
                Image(systemName: "chevron.down").font(.system(size: 8, weight: .semibold)).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 8)
            .frame(minHeight: 22)
            .contentShape(Rectangle())
        }
        .instantTooltip(speakerQuestion ? "More answers: none of these, several voices, two voices with the word split, or a comment"
                                        : "More answers")
        .accessibilityLabel("More answers")
        .accessibilityIdentifier("meetings.row.more")
        .popover(item: $morePopover, arrowEdge: .bottom) { popover in
            switch popover {
            case .comment: ListenCommentEditor(row: row, detail: detail) { morePopover = nil }
            case .voices: ListenVoicesEditor(row: row, detail: detail) { morePopover = nil }
            }
        }
    }

    private var sources: some View {
        HStack(spacing: 8) {
            Text("From").font(.system(size: 11)).foregroundStyle(.tertiary)
            ForEach(Array(Self.shownSources(row).enumerated()), id: \.offset) { _, source in
                switch source {
                case .line(let at, _, let text):
                    HStack(spacing: 4) {
                        if let player {
                            MomentButton(player: player, meeting: detail.id, target: .time(at.sec), label: at.text, source: .transcript,
                                         shown: play.button(.time(at.sec)))
                        }
                        if let text = Self.sourceQuote(text, in: row) {
                            Text(verbatim: "“\(text)”").font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                case .document(let path, let line):
                    // A click opens the document at the cited line; the right-click menu keeps Finder and reveal.
                    PathLabel(path: path, font: .system(size: 11), showIcons: false, line: line,
                              title: PinCard.sourceTitle(source), color: .accentColor)
                case .commit(let sha):
                    Text(verbatim: String(sha.prefix(10))).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary)
                case .workItem(let id):
                    Text(verbatim: "#\(id)").font(.system(size: 11)).foregroundStyle(.secondary)
                case .url(let url):
                    if let link = URL(string: url) { Link(link.host ?? url, destination: link).font(.system(size: 11)) }
                case .other:
                    EmptyView()
                }
            }
        }
        .lineLimit(1)
    }

    // MARK: Folded

    /// A decided row, folded in place (R16): its status, who decided it and why (R35), and "Revert and edit" (G35).
    private var folded: some View {
        // A narrow column drops what the reader needs least, in this order: who decided it (the mark already says
        // that it is decided), the words of "Revert and edit" (its glyph stays), then a question's text (its answer
        // stays). Squeezed as one line, the text shrank to one character and the status to an ellipsis.
        // Each part measures as a nominal width (`FoldedShape.nominal`), so the shape follows the column's width
        // and not a row's own words: measured by its words, a row with a short answer kept its status and the row
        // under it did not.
        // The list picks the shape from its width (`foldedFit`): a `ViewThatFits` of the three built every shape
        // of every folded row on each measurement of the list (2026-11-11 lag report).
        let shapes = Self.foldedShapes(isQuestion: Self.foldedAnswer(row) != nil)
        return foldedLine(shapes[min(max(foldedFit, 0), shapes.count - 1)])
    }

    /// One shape of the folded line: the room its text needs to be worth showing (nil: no text), and whether it says
    /// who decided it and writes "Revert and edit" out.
    struct FoldedShape: Hashable {
        let textWidth: CGFloat?
        let words: Bool
        let revertWords: Bool

        /// The widths the parts measure as when the line picks its shape: a label, an answer, who decided it.
        enum Nominal {
            static let label: CGFloat = 30
            static let answer: CGFloat = 130
            static let words: CGFloat = 110
            static let gap: CGFloat = 8
        }
    }

    /// The folded line's shapes from the widest to the narrowest. A row without an answer of its own keeps its text in
    /// every shape, because the text is all it says.
    static func foldedShapes(isQuestion: Bool) -> [FoldedShape] {
        [FoldedShape(textWidth: 150, words: true, revertWords: true),
         FoldedShape(textWidth: 90, words: false, revertWords: true),
         FoldedShape(textWidth: isQuestion ? nil : 60, words: false, revertWords: false)]
    }

    /// Which of `foldedShapes` fits `room` (the row's width): the first whose parts fit at their ideal widths, in the
    /// order the `ViewThatFits` it replaces tried them, else the last. The widest before the room is known.
    static func foldedFit(_ row: ReviewRow, busy: Bool, room: CGFloat?) -> Int {
        let shapes = foldedShapes(isQuestion: foldedAnswer(row) != nil)
        guard let room else { return 0 }
        return shapes.firstIndex { foldedNeed(row, shape: $0, busy: busy) <= room } ?? shapes.count - 1
    }

    /// The width a folded line of `shape` asks for: each part at its ideal width (`foldedLine` term by term), the
    /// line's gap between them.
    @MainActor
    static func foldedNeed(_ row: ReviewRow, shape: FoldedShape, busy: Bool) -> CGFloat {
        let answer = foldedAnswer(row) != nil
        var parts: [CGFloat] = [
            KitTextWidth.symbol(unfoldGlyph, size: 9, weight: .semibold),
            KitTextWidth.symbol(row.status == "confirmed" ? "checkmark.circle.fill" : "xmark.circle", size: 13, weight: .regular),
            FoldedShape.Nominal.label,
        ]
        if !shape.words, let glyph = actorGlyph(row) { parts.append(KitTextWidth.symbol(glyph, size: 9.5, weight: .semibold) - 4) }
        if let width = shape.textWidth { parts.append(width + (answer ? 0 : FoldedShape.Nominal.answer + FoldedShape.Nominal.gap)) }
        if answer { parts.append(FoldedShape.Nominal.answer) }
        if shape.words { parts.append(FoldedShape.Nominal.words) }
        parts.append(6) // the spacer's minimum
        if busy { parts.append(16) } // a small ProgressView
        parts.append(shape.revertWords ? KitTextWidth.text("Revert and edit", size: 12, weight: .regular) : 22) // or an IconButton
        parts.append(22) // the history IconButton
        return parts.reduce(0, +) + FoldedShape.Nominal.gap * CGFloat(parts.count - 1)
    }

    /// The folded line's glyph that says a click unfolds it (U14).
    static let unfoldGlyph = "chevron.right"

    private func foldedLine(_ shape: FoldedShape) -> some View {
        // A row without an answer of its own measures its text as the text and an answer, so it takes the shape the
        // questions around it take.
        let answerRoom = Self.foldedAnswer(row) == nil ? FoldedShape.Nominal.answer + FoldedShape.Nominal.gap : 0
        return HStack(spacing: FoldedShape.Nominal.gap) {
            // Everything before the spacer is one click target that unfolds the row (U14). It ranks above the spacer:
            // beside a spacer of its own priority, the line's text got half the free room and truncated with room to spare.
            foldedSummary(shape, answerRoom: answerRoom)
                .contentShape(Rectangle())
                .onTapGesture { unfold() }
                .frameProbe("meetings.row.\(row.id).folded")
                .layoutPriority(1)
            Spacer(minLength: 6)
            if busy { ProgressView().controlSize(.small) }
            revertButton(words: shape.revertWords)
            IconButton(systemName: "clock.arrow.circlepath", tooltip: "This row's history") { detail.openHistory(item: row.id) }
                .accessibilityLabel("History of \(row.label)")
        }
    }

    /// A click on the folded line: the row is selected, as a click anywhere on a row selects it, and unfolds.
    private func unfold() {
        selectTitle()
        detail.toggleUnfolded(row.id)
    }

    /// The folded line's text part: the unfold glyph, the decided mark, the label, the item text, then a short status.
    /// The item text keeps its room: the status is a few words, and the reason waits for the unfolded row (U14: the
    /// 232-character reason of an agent pass left "i132 …" of the item).
    private func foldedSummary(_ shape: FoldedShape, answerRoom: CGFloat) -> some View {
        HStack(spacing: FoldedShape.Nominal.gap) {
            Image(systemName: Self.unfoldGlyph).font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
                .instantTooltip("Click the row to unfold it: why, who decided it and when")
                .accessibilityHidden(true)
            decidedMark
            Text(verbatim: row.label).font(.system(size: 11, weight: .semibold).monospacedDigit()).foregroundStyle(.secondary)
                .lineLimit(1).fixedSize()
                .frame(idealWidth: FoldedShape.Nominal.label, alignment: .leading)
                .instantTooltip(shape.textWidth == nil ? Self.foldedText(row) : "")
            if !shape.words, let glyph = Self.actorGlyph(row) {
                // The words that say who decided it are gone in this shape; a decision the reader did not make keeps a
                // mark. It stands after the label, so the labels of the rows keep one column.
                Image(systemName: glyph).font(.system(size: 9.5, weight: .semibold)).foregroundStyle(.secondary)
                    .padding(.horizontal, -2)
                    .instantTooltip(Self.decidedWords(row))
                    .accessibilityLabel(Self.decidedWords(row))
            }
            if let width = shape.textWidth {
                // Below the short status: the status stays whole and the text takes all the room after it. The ideal
                // width is the room this shape asks for its text.
                Text(verbatim: Self.foldedText(row)).font(.system(size: 12.5)).lineLimit(1).truncationMode(.tail)
                    .frame(idealWidth: width + answerRoom, alignment: .leading)
                    .layoutPriority(0.5)
            }
            decidedTail(words: shape.words)
        }
    }

    private var decidedMark: some View {
        let state = DecisionState.of(status: row.status)
        return Image(systemName: row.status == "confirmed" ? "checkmark.circle.fill" : "xmark.circle")
            .foregroundStyle(stateLook == .shade ? (state == .confirmed ? KitPalette.added : KitPalette.faint)
                             : (state == .rejected ? KitHue.danger.ink : KitHue.done.ink))
            .instantTooltip(Self.decidedWords(row))
            .accessibilityHidden(true)
    }

    /// The mark of a decision the reader did not make: an agent or a rule. A person's own decision has none, so a row
    /// that something else decided stands out where the line has no room for "Confirmed by an agent (…)".
    static func actorGlyph(_ row: ReviewRow) -> String? {
        switch row.decision?.actor.kind {
        case "agent": return "sparkles"
        case "rule": return "gearshape"
        default: return nil
        }
    }

    /// What the row was decided as, then who decided it and why. The answer never truncates: the question before it
    /// gives way first, because a folded question that hides its answer says nothing.
    @ViewBuilder
    private func decidedTail(words: Bool) -> some View {
        if let answer = Self.foldedAnswer(row) {
            Text(verbatim: "→ \(answer)").font(.system(size: 12.5, weight: .semibold))
                .fixedSize(horizontal: false, vertical: true)
                .frame(idealWidth: FoldedShape.Nominal.answer, alignment: .leading)
                .layoutPriority(2)
                .instantTooltip("\(answer)\n\(Self.decidedWords(row))")
        }
        if words {
            // A few words: who decided it, never why. The whole reason is the tooltip and the unfolded row's paragraph.
            Text(verbatim: Self.foldedStatus(row)).font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1)
                .frame(idealWidth: FoldedShape.Nominal.words, alignment: .leading)
                .layoutPriority(1)
                .instantTooltip(Self.decidedWords(row))
        }
    }

    @ViewBuilder
    private func revertButton(words: Bool) -> some View {
        let tooltip = row.isQuestion
            ? "Change the answer: it stays until you pick another, and what it carried is asked again"
            : "Take this decision back for this row and edit it"
        if words {
            LiveButton(tooltip: tooltip, enabled: !busy, pressable: true, action: { detail.revertAndEdit(row) }) {
                Text("Revert and edit").font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(1).fixedSize()
            }
        } else {
            IconButton(systemName: "arrow.uturn.backward", tooltip: "Revert and edit: \(tooltip.lowercased())") { detail.revertAndEdit(row) }
                .disabled(busy)
                .accessibilityLabel("Revert and edit \(row.label)")
        }
    }

    /// The folded line's text. A question reads as its time and what it asked (its answer follows as its own text); any
    /// other row reads as `items` prints it, which already ends in what it was decided as.
    static func foldedText(_ row: ReviewRow) -> String {
        guard row.isQuestion, let asked = asked(row) else { return row.what }
        return [row.whenText, asked].compactMap { $0 }.joined(separator: " ")
    }

    /// What a question asks, as one string.
    static func asked(_ row: ReviewRow) -> String? {
        for part in row.parts { if case .asks(let pieces) = part { return pieces.map(\.text).joined() } }
        return nil
    }

    /// A row's title where its time and its answer stand beside it (the pin's card): what a question asks, else the
    /// one-line text. The one-line text of a question starts with its time and ends in its answer.
    static func title(_ row: ReviewRow) -> String {
        row.isQuestion ? asked(row) ?? row.what : row.what
    }

    /// The sources a row's "From" line shows. A transcript line at the row's own time whose words the row already
    /// quotes is left out: it was the header's time button again, on a line of its own, on most rows of a long meeting.
    static func shownSources(_ row: ReviewRow) -> [RowSource] {
        row.sources.filter { source in
            guard case .line(let at, _, let text) = source else { return true }
            return sourceQuote(text, in: row) != nil || at.sec != row.whenSec
        }
    }

    /// True when a row's who line says what its title says: a speaker range's title is "Speaker 2 01:12 → Alice" and
    /// its who line "Speaker 2 → Alice", the same two names one line apart.
    static func whoRepeatsTitle(_ who: String, title: String, when: String?) -> Bool {
        let bare = when.map { title.replacingOccurrences(of: " \($0)", with: "") } ?? title
        return bare == who
    }

    /// The answer a folded question shows after its text; nil for a row whose text already carries it.
    static func foldedAnswer(_ row: ReviewRow) -> String? {
        guard row.isQuestion, let answer = row.answer, !answer.isEmpty else { return nil }
        return answer
    }

    /// "It settles 1 item" with each item as a live reference (R17's rule for times, kept for items): the reference
    /// names the row in words, the pointer shows its text, and a click selects it in the list.
    private func settlesLine(_ text: String, items: [String]) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "checkmark.seal").font(.system(size: 10)).foregroundStyle(.tertiary).frame(width: 14).accessibilityHidden(true)
            SettlesReferences(text: text, items: items, references: references, detail: detail)
        }
    }

    /// The speaker a row names in its "who" line.
    static func who(_ row: ReviewRow) -> String? {
        for part in row.parts { if case .who(let text) = part { return text } }
        return nil
    }

    /// A source line's words, unless the row already quotes them as what was said: the same sentence twice in one row
    /// (what was said, and where it comes from) was noise. Its time stays, so the source still plays.
    static func sourceQuote(_ text: String?, in row: ReviewRow) -> String? {
        guard let text else { return nil }
        let cut = CharacterSet(charactersIn: "…").union(.whitespaces)
        let quote = text.trimmingCharacters(in: cut)
        guard !quote.isEmpty else { return nil }
        let quoted = row.parts.contains { part in
            guard case .said(let words, _, _) = part else { return false }
            let said = words.trimmingCharacters(in: cut)
            return !said.isEmpty && (said.contains(quote) || quote.contains(said))
        }
        return quoted ? nil : text
    }

    /// How a row is named where another row refers to it: "Speaker range 1:45:15–1:53:22", never a bare item id.
    static func reference(_ row: ReviewRow) -> String {
        "\(row.kindWord) \(row.whenText ?? row.label)"
    }

    /// "Confirmed by an agent (Claude Code, session 3f98b772)", "Rejected by you".
    static func decidedWords(_ row: ReviewRow) -> String {
        let status = MeetingsWords.status(row.status)
        guard let decision = row.decision else { return status }
        return "\(status) by \(decision.by)" + (decision.reason.map { ": \($0)" } ?? "")
    }

    /// The folded line's status: "Rejected by an agent", "Confirmed by you" (U14). The actor's session and the reason
    /// wait for the tooltip and the unfolded row.
    static func foldedStatus(_ row: ReviewRow) -> String {
        let status = MeetingsWords.status(row.status)
        guard let decision = row.decision else { return status }
        return "\(status) by \(MeetingsWords.shortActor(decision.actor))"
    }

    /// The unfolded row's status line: "Rejected by an agent (Claude Code, session a1523c66) · Today 18:15".
    static func decidedByAndWhen(_ row: ReviewRow) -> String {
        let status = MeetingsWords.status(row.status)
        guard let decision = row.decision else { return status }
        let when = MeetingsFormat.dayTime(decision.at)
        return "\(status) by \(decision.by)" + (when.isEmpty ? "" : " · \(when)")
    }

    static func editWord(_ edit: String) -> String {
        switch edit {
        case "spelling": return "Spelling"
        case "person": return "Person"
        case "answer": return "Answer"
        default: return "Edit"
        }
    }

    // MARK: Accessibility

    private var accessibilityLabel: String {
        let state = row.isOpen ? "open" : Self.decidedWords(row)
        return [row.label, row.kindWord, row.what, state, row.questionPriority].compactMap { $0 }.joined(separator: ", ")
    }

    @ViewBuilder
    private var actions: some View {
        if row.isOpen {
            ForEach(row.choices) { choice in
                Button(choice.label) { detail.choose(choice, on: row) }
            }
            if row.edit != "none" { Button("Edit") { detail.edit(row) } }
        } else {
            Button(unfolded ? "Fold the decision" : "Show the whole decision") { detail.toggleUnfolded(row.id) }
            Button("Revert and edit") { detail.revertAndEdit(row) }
        }
        if row.isQuestion { Button("Edit question wording") { detail.editQuestion(row) } }
        if let player { Button("Play") { player.play(row.target, in: detail.id, from: .row) } }
        Button("History") { detail.openHistory(item: row.id) }
    }
}

/// One answer choice: its label, its number key when the row is selected (G23), and the engine's confidence as
/// secondary monospaced digits (R49, G66); none where the engine has none.
private struct ChoiceButton: View {
    let choice: RowChoice
    /// Suggested, confirmed (the row's answer), rejected or plain: each its own hue and glyph (genesiscz.md 12a).
    let state: DecisionState
    /// `meetings.rows.stateLook`, read once by the row.
    let stateLook: MeetingsPreferences.Rows.StateLook
    /// The choice's score is a voice cosine (`ReviewRow.scoresByVoice`): "0.61", never "61 %" (U13).
    var cosine = false
    let number: Int?
    let enabled: Bool
    let action: () -> Void
    @Environment(\.kitLook) private var look

    /// The chip's ground. A suggestion is tentative: a tint of its hue with a dashed outline. A confirmed answer is a
    /// solid tint of the done hue. `shade` keeps the older look, where only the suggestion is tinted.
    @ViewBuilder
    private var ground: some View {
        let hue = state.hue(stateLook)
        let shape = RoundedRectangle(cornerRadius: look == .classic ? 6 : look.radius(.soft, height: 22, legacy: 6))
        if look == .classic {
            shape.fill(hue.map { $0.ink.opacity(0.18) } ?? Color.secondary.opacity(state == .suggested ? 0.18 : 0.08))
        } else {
            KitSurfaceBackground(look.surface(hue == nil ? .soft : .tinted, hue: hue ?? .neutral),
                                 radius: look.radius(.soft, height: 22, legacy: 6), corners: look.corners)
        }
        if stateLook == .hueAndGlyph, state.dashed, let hue {
            shape.strokeBorder(hue.ink.opacity(0.75), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
        }
    }

    var body: some View {
        // lint-rules-ignore: short list (a row's two to four answer choices; LiveButton reads the review row's liveness)
        LiveButton(tooltip: choice.hint ?? tooltip, enabled: enabled, pressable: true, action: action) {
            HStack(spacing: 5) {
                if let number {
                    Text(verbatim: "\(number)").font(.system(size: 10, weight: .semibold).monospacedDigit()).foregroundStyle(.tertiary)
                }
                if let glyph = state.glyph(stateLook) {
                    Image(systemName: glyph).font(.system(size: 10, weight: .semibold))
                }
                Text(verbatim: choice.label).font(.system(size: 12.5, weight: state == .plain ? .regular : .semibold))
                    .strikethrough(state.struck)
                if let score = MeetingsWords.score(choice.confidence, cosine: cosine) {
                    // With its sign, as the row's header writes it: a bare "58" beside a name read as a count. A voice
                    // cosine keeps its two decimals, as the header's voice mark does.
                    Text(verbatim: score).font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            .foregroundStyle(Self.ink(state: state, stateLook: stateLook, kitLook: look))
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(ground)
        }
        .accessibilityLabel([choice.label, choice.confidence.map { cosine ? "voice match \(VoiceScore.text($0))" : "\(Int(($0 * 100).rounded())) percent" },
                             state.words.isEmpty ? nil : state.words]
            .compactMap { $0 }.joined(separator: ", "))
    }

    /// The label's ink: the state's hue, except the older look, which tinted only a suggestion and only in a kit look.
    static func ink(state: DecisionState, stateLook: MeetingsPreferences.Rows.StateLook, kitLook: KitLook) -> AnyShapeStyle {
        guard let hue = state.hue(stateLook), stateLook == .hueAndGlyph || kitLook != .classic else { return AnyShapeStyle(.primary) }
        return AnyShapeStyle(hue.ink)
    }

    private var tooltip: String {
        switch state {
        case .confirmed: return "The confirmed answer"
        case .rejected: return "Rejected"
        default: break
        }
        switch choice.role {
        case "suggested": return "The suggestion"
        case "presumed": return "The best other candidate"
        case "heard": return "The words as they were said"
        case "earlier": return "The answer of an earlier question about the same words"
        case "none": return "\(choice.label): what it decides is rejected"
        case "split": return "Several voices: one question per line and voice"
        case "skip": return "Leave it open for now"
        default: return "Answer “\(choice.label)”"
        }
    }
}

/// A row's inline editor (R10, R11, G4, G6, G8): the typed value, kept in the model by row id so a fold or a re-read
/// keeps it, and a reason (G5); Return saves, Esc closes and keeps the draft.
private struct RowEditor: View {
    let row: ReviewRow
    let detail: MeetingDetailModel
    /// The question asks who speaks (`ReviewRowView.asksSpeaker`).
    var asksSpeaker = false
    @FocusState private var focused: Bool
    @FocusState private var reasonFocused: Bool
    @FocusState private var commentFocused: Bool
    /// A speaker range's voice: the person picker under the field (R23), open with the editor while
    /// `meetings.rows.openPersonPicker` is on.
    @State private var picking = false
    @State private var commenting = false
    @State private var commentText = ""
    @AppStorage(MeetingsPreferences.Rows.openPersonPicker.key) private var opensPicker =
        MeetingsPreferences.Rows.openPersonPicker.defaultValue

    /// A speaker range is confirmed as a person: the picker ranks the people in the call at its start first.
    private var picksPerson: Bool {
        (row.kind == "speaker-range" && row.edit == "person") || (row.isQuestion && asksSpeaker)
    }

    private var draft: Binding<String> {
        Binding(get: { detail.drafts[row.id] ?? "" }, set: { detail.drafts[row.id] = $0 })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                TextField(prompt, text: draft)
                    .textFieldStyle(.roundedBorder).frame(maxWidth: 320)
                    .focused($focused)
                    .onSubmit { detail.submitDraft(on: row) }
                    .onExitCommand { detail.closeEditor() }
                    .accessibilityLabel("\(ReviewRowView.editWord(row.edit)) for \(row.label)")
                    .popover(isPresented: $picking, arrowEdge: .bottom) {
                        QuestionPersonPicker(row: row, detail: detail, name: draft, cancel: { picking = false }) { name in
                            picking = false
                            detail.decide(row, row.isQuestion ? .answer(row.id, name) : .confirm([row.id], speaker: name))
                        }
                    }
                if picksPerson {
                    IconButton(systemName: "person.crop.circle.badge.questionmark", tooltip: "Pick the person from the people you know") {
                        picking = true
                    }
                }
                if row.isQuestion {
                    GhostButton("Something else…", symbol: "text.bubble", tooltip: "Comment and keep this question open") { commenting = true }
                        .popover(isPresented: $commenting) {
                            VStack(alignment: .leading, spacing: 8) {
                                TextField("Your comment", text: $commentText).frame(width: 320).focused($commentFocused)
                                Button("Save comment") {
                                    detail.decide(row, .answer(row.id, "", comment: commentText), askReach: false)
                                    commenting = false
                                }.disabled(commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }.padding()
                        }
                }
                GhostButton("Save", symbol: "return", tooltip: "Save it (Return); it is confirmed so") { detail.submitDraft(on: row) }
                    .disabled(MeetingDetailModel.draftDecision(detail.drafts[row.id], on: row) == nil)
                IconButton(systemName: "xmark", tooltip: "Close the editor; what you typed stays (Esc)") { detail.closeEditor() }
            }
            TextField("Reason (optional): kept with the decision", text: Binding(get: { detail.reasons[row.id] ?? "" },
                                                                                 set: { detail.reasons[row.id] = $0 }))
                .textFieldStyle(.roundedBorder).frame(maxWidth: 420)
                .focused($reasonFocused)
                .accessibilityLabel("Reason for \(row.label)")
                .accessibilityIdentifier("meetings.row.\(row.id).reason")
                .onSubmit { detail.submitDraft(on: row) }
        }
        .onAppear {
            focused = true
            if picksPerson && opensPicker { picking = true }
        }
        .modifier(PauseQuestionPlayback(player: detail.window?.player,
                                        editing: focused || reasonFocused || commentFocused || picking || commenting))
    }

    private var prompt: String {
        switch row.edit {
        case "spelling": return "The right spelling"
        case "person": return "Who it is"
        default: return "Search or own comment:"
        }
    }
}

/// Reads the extra evidence separately, keeping the value row's equality independent of the whole rows reply.
private struct QuestionEvidence: View {
    let row: ReviewRow
    let detail: MeetingDetailModel
    let expanded: Bool
    /// The question's own speaker: its lines drop the name the card already shows.
    var speaker: String? = nil

    var body: some View {
        Group {
            if let evidence = detail.rows.value?.questionDetailsByID[row.id] {
                QuestionLines(evidence: evidence, expanded: expanded, answered: !row.isOpen, speaker: speaker,
                              player: detail.window?.player, meeting: detail.id)
            } else if expanded {
                ForEach(Array(row.parts.enumerated()), id: \.offset) { _, part in
                    if case .said(let text, _, _) = part { Text(verbatim: text).font(.system(size: 12)).italic() }
                }
            }
        }
        .onChange(of: row.decision?.token, initial: true) { _, _ in
            if (row.decision?.question == row.id || row.decision?.question == row.label),
               detail.rows.value?.needsQuestionDetails(for: row) == true { detail.readRows(quiet: true) }
        }
    }
}

struct QuestionLines: View {
    let evidence: QuestionDetails
    let expanded: Bool
    let answered: Bool
    /// The question's own speaker: a line said by that speaker drops the name the card already shows.
    var speaker: String? = nil
    /// Each line's time plays it as a `MomentButton`, the one play control of the card (the header's time is one).
    /// Without a player (a test, a card outside the window) the time is plain text.
    var player: MomentPlayer? = nil
    var meeting: String? = nil
    /// The lines shown before "All N lines".
    static let foldedLines = 3
    @State private var showsAll = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if expanded {
                Text("Decides \(Plural.count(evidence.impact.lines, "line")), \(Plural.count(evidence.impact.words, "word")); same doubt on \(Plural.count(evidence.impact.sameDoubtLines, "line"))")
                    .foregroundStyle(.secondary)
                ForEach(evidence.decidedLines.prefix(Self.foldedLines), id: \.index) { line in lineRow(line) }
                if evidence.decidedLines.count > Self.foldedLines {
                    GenDisclosure(isExpanded: $showsAll, minHeight: 22, identifier: "meetings.question.lines") {
                        VStack(alignment: .leading, spacing: 5) {
                            ForEach(evidence.decidedLines.dropFirst(Self.foldedLines), id: \.index) { line in lineRow(line) }
                        }
                    } label: {
                        Text(verbatim: Self.allLinesWords(evidence)).foregroundStyle(.secondary)
                    }
                }
            }
            if expanded, !answered, let left = evidence.notPlayedLines, !left.isEmpty {
                Text("\(Plural.count(left.count, "more line")) of this question \(left.count == 1 ? "is" : "are") not in the clip and \(left.count == 1 ? "stays" : "stay") open")
                    .foregroundStyle(.secondary)
            }
            if answered, let raised = evidence.raisedLines, !raised.isEmpty {
                Text("Raised confidence on \(Plural.count(raised.count, "line"))").foregroundStyle(.secondary)
            }
        }.font(.system(size: 12))
    }

    /// "All 16 lines (276 words)", or the lines alone when the words count covers more than the listed lines.
    static func allLinesWords(_ evidence: QuestionDetails) -> String {
        let lines = Plural.count(evidence.decidedLines.count, "line")
        return evidence.decidedLines.count == evidence.impact.lines ? "All \(lines) (\(Plural.count(evidence.impact.words, "word")))" : "All \(lines)"
    }

    /// One decided line: its time in a fixed column, so every text starts at the same x, then its words.
    private func lineRow(_ line: QuestionDetails.Line) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Group {
                if let start = line.startSec, let player, let meeting {
                    MomentButton(player: player, meeting: meeting, target: .time(start), label: MeetingsFormat.clock(start), source: .row)
                } else if let start = line.startSec {
                    Text(verbatim: MeetingsFormat.clock(start)).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            .frame(width: 76, alignment: .leading)
            Text(verbatim: line.speaker == speaker ? line.text : "\(line.speaker): \(line.text)")
                .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// A settles line's text and its items as live references. Its own view, because it reads the meeting's rows: read in
/// the row's body, every new rows list (one per decision) re-ran every row that settles something.
private struct SettlesReferences: View {
    let text: String
    let items: [String]
    /// The settled rows in words, found once per rows change (`ItemsProjection.references`). A row the list did not
    /// project (an empty list in a test) names its items by number.
    let references: [ItemsProjection.Reference]
    let detail: MeetingDetailModel

    var body: some View {
        WrapLayout(spacing: 6, lineSpacing: 2) {
            Text(verbatim: items.isEmpty ? text : "\(text):").font(.system(size: 12.5)).foregroundStyle(.secondary)
            ForEach(items, id: \.self) { id in
                let settled = references.first { $0.id == id }
                // lint-rules-ignore: short list (the one to three items a question settles; LiveButton reads the review row's liveness)
                LiveButton(tooltip: settled.map { "\($0.what). Click to select it in the list." } ?? "Item \(id)", pressable: true,
                           action: { detail.reveal(row: id) }) {
                    Text(verbatim: settled?.words ?? "Item \(id)").font(.system(size: 12)).foregroundStyle(Color.accentColor)
                }
                .accessibilityLabel("Select \(settled?.words ?? "item \(id)")")
            }
        }
    }
}

/// The playing row's own timeline in the header's free room (R25, G-ROW-1). In a narrow header it gives up its length
/// text first, then itself: squeezed under its smallest width, its flag drew over the text and the row's time wrapped
/// to two lines. The shape comes from the slot's width, written at whole points: a `ViewThatFits` built both bars on
/// every measurement of the row.
private struct PlayingBarSlot: View {
    let span: ZoomSpan
    let player: MomentPlayer
    let meeting: String
    /// The slot's width in whole points; nil until its first layout.
    @State private var room: CGFloat?

    var body: some View {
        let withLength = room.map { $0 >= PlayingRowBar.smallestWidth(length: true) } ?? true
        let fits = room.map { $0 >= PlayingRowBar.smallestWidth(length: false) } ?? true
        ZStack(alignment: .leading) {
            if fits {
                let smallest = PlayingRowBar.smallestWidth(length: withLength)
                PlayingRowBar(span: span, position: { player.position }, showsLength: withLength,
                              onFlag: { player.playTime($0, in: meeting, from: .outside) },
                              onSeek: { player.playTime($0, in: meeting, from: .outside) })
                    .frame(minWidth: smallest, idealWidth: smallest, maxWidth: .infinity)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded(.down) } action: { room = $0 }
    }
}
