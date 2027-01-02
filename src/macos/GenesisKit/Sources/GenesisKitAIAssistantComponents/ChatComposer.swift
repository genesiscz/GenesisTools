// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatComposer.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatComposer.swift
//
//  Where a question is written, with the model, the level of thinking and where the text goes.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI

/// The field with its lists. Everything that it shows is in `Values`, and an action that is nil draws no control. With no
/// value but the draft it is a field with a send button.
public struct ChatComposer: View {
    public struct Values: Equatable {
        public init() {}

        public var chips: [ChatChip] = []
        public var skill: ChatSkill?
        /// For "/".
        public var skills: [ChatSkillRow] = []
        public var shortcuts: [ChatShortcut] = []
        /// The ready questions of the app. One of the person with the same name takes its place.
        public var ready: [ChatShortcut] = []
        /// For "@".
        public var things: [NamedThing] = []
        public var waiting: [ChatWaiting] = []
        public var isBusy = false
        /// Why a question cannot be asked now.
        public var blocker: String?
        public var pick: ChatPick?
        public var choices: [ChatChoice] = []
        /// Where the next question goes.
        public var destination: ChatDestination?
        /// What this chat allows.
        public var allowances: Set<String> = []
        public var readingFiles = 0
        public var attachNote: String?
        /// Files are attached, so the ready question for them can be asked.
        public var hasFiles = false
        /// A next question is offered, which Tab in the empty field takes.
        public var hasNext = false
        /// A card waits, which Command-Return runs.
        public var hasOfferedCard = false
        public var focusRequest = 0
        /// Counts up when the list of commands should open.
        public var commandsRequest = 0
    }

    public struct Actions {
        public init() {}

        public var send: () -> Void = {}
        public var stop: () -> Void = {}
        /// Presses the newest card.
        public var commandReturn: () -> Void = {}
        /// True when it took the key.
        public var escape: () -> Bool = { false }
        /// The question before goes back into the empty field.
        public var recall: () -> Void = {}
        public var takeNext: () -> Void = {}
        public var take: (NamedThing) -> Void = { _ in }
        public var takeSkill: (ChatSkillRow) -> Void = { _ in }
        public var removeSkill: () -> Void = {}
        public var remove: (ChatChip) -> Void = { _ in }
        public var choose: (ChatChoice.ID) -> Void = { _ in }
        public var chooseEffort: (String?) -> Void = { _ in }
        public var menuOpened: () -> Void = {}
        public var loadSkills: () -> Void = {}
        public var loadThings: () -> Void = {}
        /// What is typed behind "@". Nil: the list of things is not open.
        public var typedThing: (String?) -> Void = { _ in }
        public var sendNow: (ChatWaiting.ID) -> Void = { _ in }
        public var backToField: (ChatWaiting.ID) -> Void = { _ in }
        public var saveShortcuts: ([ChatShortcut]) -> Void = { _ in }
        public var focus: () -> Void = {}
        /// The commands are shown.
        public var commandsShown: () async -> Void = {}
        /// The field goes away.
        public var disappeared: () -> Void = {}
        /// Says which panel is open over the chat, so that Escape closes it first.
        public var panel: (((() -> Void)?) -> Void)?
        /// Nil: the app has no ready question for files.
        public var askSeenBefore: (() -> Void)?
        /// Nil: the app cannot read an answer aloud.
        public var readLastAnswer: (() -> Void)?
        /// Nil: this engine takes no files.
        public var addFiles: (([URL]) -> Void)?
        public var addPicture: ((CGImage) -> Void)?
        /// More rows of the menu "+", and lines above the field. They come from `PluginScreens`.
        public var attach: [ScreenAction] = []
        public var offers: [AnyView] = []
        /// What a row of the menu "+" opens beside it, such as a calendar.
        public var attachPanel: AnyView?
        /// Nil: the app cannot frame a part of the screen.
        public var framePart: (() -> Void)?
        /// Nil: the app has no page for models.
        public var openAnswers: (() -> Void)?
        /// Only a column beside the content of the app and the small bar have one.
        public var close: (() -> Void)?
        /// Only the small bar has one: Command-Return takes the chat to its window.
        public var inWindow: (() -> Void)?
    }

    @Binding var draft: String
    let values: Values
    /// Nil: the app has no commands, and there is no button for them.
    let rules: CommandRulesModel?
    let dictation: ChatDictation?
    @Binding var showsAttachPanel: Bool
    let actions: Actions

    public init(draft: Binding<String>, values: Values = Values(), rules: CommandRulesModel? = nil,
                dictation: ChatDictation? = nil, showsAttachPanel: Binding<Bool> = .constant(false), actions: Actions = Actions()) {
        _draft = draft
        self.values = values
        self.rules = rules
        self.dictation = dictation
        _showsAttachPanel = showsAttachPanel
        self.actions = actions
    }

    @State private var fieldHeight = ChatField.lineHeight
    @State private var hasKeys = false
    @State private var width: CGFloat = 760
    @State private var showsModels = false
    @State private var showsEfforts = false
    @State private var showsCommands = false
    @State private var slash = ChatSlashMenu()
    @State private var showsShortcuts = false
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words

    public static let widest: CGFloat = 760
    /// Below this the words of the place and of the level go away, and the symbols stay.
    private var isNarrow: Bool { width < 420 }
    /// Below this the name of the model needs the room of its symbol.
    private var isTight: Bool { width < 340 }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if let blocker = values.blocker { blocked(blocker) }
            card
        }
        .frame(maxWidth: Self.widest)
        .padding(.horizontal, look.sizes.md)
        .padding(.bottom, look.sizes.md)
        .padding(.top, look.sizes.xs)
        .frame(maxWidth: .infinity)
        .onChange(of: draft) { before, draft in
            slash.typed(draft)
            actions.typedThing(ChatMentions.typed(in: draft))
            // Asked once when the list opens, not at each key.
            if draft.hasPrefix("/"), !before.hasPrefix("/") { actions.loadSkills() }
            if ChatMentions.typed(in: draft) != nil, ChatMentions.typed(in: before) == nil { actions.loadThings() }
        }
        .sheet(isPresented: $showsShortcuts) {
            ChatShortcutsSheet(shortcuts: values.shortcuts) {
                actions.saveShortcuts($0)
                showsShortcuts = false
                actions.focus()
            }
        }
    }

    private var listed: [ChatSlashItem] {
        slash.items(for: draft, saved: values.shortcuts, ready: values.ready, skills: values.skills, mentions: values.things)
    }

    private func take(_ item: ChatSlashItem) {
        switch item {
        case .ask(let shortcut):
            draft = shortcut.question
            actions.send()
        case .edit:
            draft = ""
            showsShortcuts = true
        case .skill(let row):
            actions.takeSkill(row)
        case .mention(let mention):
            actions.take(mention)
        }
    }

    private func blocked(_ blocker: String) -> some View {
        HStack(spacing: look.sizes.md) {
            Image(systemName: "exclamationmark.circle")
                .foregroundColor(look.colors.warning)
                .accessibilityHidden(true)
            Text(verbatim: blocker)
                .font(look.font(.body, size: 13))
                .foregroundColor(look.colors.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let openAnswers = actions.openAnswers {
                Button(words.openModels, action: openAnswers)
                    .controlSize(.small)
                    .accessibilityIdentifier("chat.openAnswers")
            }
        }
        .padding(.horizontal, look.sizes.md)
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if !listed.isEmpty {
                ChatSlashList(items: listed, selected: slash.selected, take: take)
                Rectangle().fill(look.colors.glassBorder).frame(height: 1).accessibilityHidden(true)
            }
            if !values.waiting.isEmpty {
                ChatWaitingList(items: values.waiting, sendNow: actions.sendNow, takeBack: actions.backToField)
                Rectangle().fill(look.colors.glassBorder).frame(height: 1).accessibilityHidden(true)
            }
            if !values.chips.isEmpty || values.skill != nil { chips }
            if values.readingFiles > 0 || values.attachNote != nil || values.hasFiles { fileLine }
            if let dictation { DictationRow(dictation: dictation) }
            ForEach(actions.offers.indices, id: \.self) { actions.offers[$0] }
            field
            tools
        }
        .padding(look.sizes.md)
        .padding(.bottom, -look.sizes.xs)
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.lg))
        .overlay(RoundedRectangle(cornerRadius: look.corners.lg)
            .stroke(hasKeys ? look.colors.accent.opacity(0.45) : look.colors.glassBorder, lineWidth: 1))
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .takesEscape(actions.panel, whileOpen: hasOpenPanel) {
            showsModels = false
            showsEfforts = false
            showsCommands = false
            showsAttachPanel = false
        }
        .onDisappear {
            dictation?.cancel()
            actions.disappeared()
            actions.typedThing(nil)
            // Another composer may be on screen with its own panel open.
            if hasOpenPanel { actions.panel?(nil) }
        }
        .background {
            if let readLastAnswer = actions.readLastAnswer {
                Button(String(localized: "Read Last Answer"), action: readLastAnswer)
                    .keyboardShortcut("s", modifiers: [.command, .shift])
                    .opacity(0)
                    .accessibilityHidden(true)
            }
        }
        .background {
            // With something typed or waiting it sends that now. A card has this key only while neither is there.
            Button(String(localized: "Send Now or Run the Waiting Command")) { commandReturn() }
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(actions.inWindow == nil && !values.hasOfferedCard && draft.isEmpty && values.waiting.isEmpty)
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    private var hasOpenPanel: Bool { showsModels || showsEfforts || showsCommands || showsAttachPanel }

    /// What is still read, why a file did not come, and the question that is ready for the files.
    private var fileLine: some View {
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            if values.readingFiles > 0 {
                HStack(spacing: look.sizes.sm) {
                    ProgressView().controlSize(.small)
                    Text(String(localized: "Reading the file")).foregroundColor(look.colors.textSecondary)
                }
            } else if values.hasFiles, let askSeenBefore = actions.askSeenBefore {
                Button(action: askSeenBefore) {
                    Label(words.seenBefore, systemImage: "clock.arrow.circlepath")
                }
                .buttonStyle(ChatToolButtonStyle())
                .disabled(values.isBusy)
                .fixedSize()
                // The button has a margin of its own, and its words start where all words of the field start.
                .padding(.leading, look.sizes.xs - look.sizes.sm)
            }
            if let note = values.attachNote {
                Text(verbatim: note)
                    .foregroundColor(look.colors.warning)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, look.sizes.xs)
            }
        }
        .font(look.font(.caption, size: 12))
    }

    private var chips: some View {
        ChatChipRows(spacing: look.sizes.sm) {
            ForEach(chipItems) { item in chip(item) }
        }
        .padding(.horizontal, look.sizes.xs)
    }

    /// What stands above the field, each with the press that takes exactly that one away.
    struct Chip: Identifiable {
        let id: String
        let symbol: String
        let text: String
        let spoken: String
        let removes: String
        let remove: () -> Void
    }

    var chipItems: [Chip] {
        let skill = values.skill.map { skill in
            Chip(id: "skill", symbol: "wand.and.stars", text: skill.name, spoken: String(localized: "Skill \(skill.name)"),
                 removes: String(localized: "Remove skill \(skill.name)"), remove: actions.removeSkill)
        }
        return [skill].compactMap(\.self) + values.chips.map { attached in
            Chip(id: attached.id.uuidString, symbol: "paperclip", text: attached.label, spoken: attached.label,
                 removes: String(localized: "Remove \(attached.label)"), remove: { actions.remove(attached) })
        }
    }

    private func chip(_ item: Chip) -> some View {
        HStack(spacing: look.sizes.xs) {
            Image(systemName: item.symbol)
                .font(.system(size: 10, weight: .semibold))
                .foregroundColor(look.colors.accent)
                .accessibilityHidden(true)
            Text(verbatim: item.text)
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.textPrimary)
                .lineLimit(1)
                .accessibilityLabel(item.spoken)
            Button(action: item.remove) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundColor(look.colors.textSecondary)
                    .frame(width: 18, height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(item.removes)
            .accessibilityLabel(item.removes)
        }
        .padding(.leading, look.sizes.sm)
        .padding(.trailing, look.sizes.xs)
        .frame(height: 24)
        .background(look.colors.accentSubtle, in: Capsule())
    }

    @ViewBuilder
    private var field: some View {
        if let dictation {
            DictationField(isDraftEmpty: draft.isEmpty, dictation: dictation) { fieldText }
        } else {
            fieldText
        }
    }

    private var fieldText: some View {
        ZStack(alignment: .topLeading) {
            if draft.isEmpty { FieldHint(isBusy: values.isBusy, idle: words.fieldHint, dictation: dictation) }
            ChatField(text: $draft, height: $fieldHeight, focusRequest: values.focusRequest,
                      perform: perform, focus: { hasKeys = $0 }, isListOpen: !listed.isEmpty,
                      hasNext: values.hasNext, voice: dictation?.fieldVoice,
                      addFiles: { actions.addFiles?($0) }, addPicture: { actions.addPicture?($0) })
                .frame(height: fieldHeight)
        }
        .padding(.horizontal, look.sizes.xs)
    }

    private var tools: some View {
        HStack(spacing: look.sizes.xs) {
            if !actions.attach.isEmpty || actions.addFiles != nil { attachMenu }
            if let framePart = actions.framePart { frameButton(framePart) }
            // The name of a program can be long, and it comes from outside. So the model takes its width before the place does.
            if hasModels { modelButton.layoutPriority(2) }
            if let pick = values.pick, !pick.choice.efforts.isEmpty { effortButton(pick) }
            if let rules { commands(rules) }
            Spacer(minLength: look.sizes.sm)
            if let destination = values.destination { place(destination).layoutPriority(1) }
            sendButton
        }
        .frame(height: 28)
    }

    // MARK: - Attachments

    private func frameButton(_ frame: @escaping () -> Void) -> some View {
        Button(action: frame) {
            Image(systemName: "viewfinder")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(look.colors.textSecondary)
        }
        .buttonStyle(ChatToolButtonStyle())
        .help(String(localized: "Frame a part of the screen"))
        .accessibilityLabel(String(localized: "Frame a part of the screen"))
    }

    private var attachMenu: some View {
        Menu {
            ForEach(actions.attach) { one in
                if one.symbol.isEmpty {
                    Button(one.title, action: one.run)
                } else {
                    Button(one.title, systemImage: one.symbol, action: one.run)
                }
            }
            if let addFiles = actions.addFiles {
                if !actions.attach.isEmpty { Divider() }
                Button(String(localized: "Add a File…")) { pickFiles(addFiles) }
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(look.colors.textSecondary)
        }
        .menuStyle(.button)
        .buttonStyle(ChatToolButtonStyle())
        .menuIndicator(.hidden)
        .fixedSize()
        .help(words.attachHelp)
        .accessibilityLabel(String(localized: "Attach"))
        .popover(isPresented: $showsAttachPanel, arrowEdge: .top) { actions.attachPanel }
    }

    private func pickFiles(_ add: @escaping ([URL]) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.message = String(localized: "Only the text of a file goes with the question.")
        panel.begin { response in
            if response == .OK { add(panel.urls) }
        }
    }

    // MARK: - Model and level

    /// An app that gives no model, no choice and no page for models has no button for them.
    var hasModels: Bool {
        values.pick != nil || !values.choices.isEmpty || values.destination != nil || actions.openAnswers != nil
    }

    private var modelName: String {
        values.pick.map { $0.choice.model ?? $0.choice.provider }
            ?? values.destination?.model ?? String(localized: "Model")
    }

    /// What the button shows. The help and VoiceOver always have the whole name.
    var shownModelName: String {
        guard isNarrow, let pick = values.pick else { return modelName }
        return ChatModelWords.short(modelName, provider: pick.choice.provider)
    }

    private var modelButton: some View {
        Button {
            (showsEfforts, showsCommands) = (false, false)
            showsModels.toggle()
            if showsModels { actions.menuOpened() }
        } label: {
            HStack(spacing: look.sizes.xs) {
                if !isTight {
                    Image(systemName: ChatModelWords.symbol(
                        provider: values.pick?.choice.id.provider ?? "",
                        place: values.pick?.choice.destination.place ?? .thisMac))
                        .foregroundColor(look.colors.textSecondary)
                }
                Text(verbatim: shownModelName)
                    .foregroundColor(look.colors.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    // A short name keeps its width, so that its version is not cut.
                    .fixedSize(horizontal: isNarrow && shownModelName.count <= 20, vertical: false)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundColor(look.colors.textTertiary)
            }
            .font(look.font(.caption, size: 12))
        }
        .buttonStyle(ChatToolButtonStyle())
        .keyboardShortcut("m", modifiers: [.command, .shift])
        .help(String(localized: "\(modelName). Choose the model (Shift Command M)"))
        .accessibilityLabel(String(localized: "Model"))
        .accessibilityValue(modelName)
        .accessibilityIdentifier("chat.model")
        .popover(isPresented: $showsModels, arrowEdge: .top) {
            ChatModelPicker(
                choices: values.choices, chosen: values.pick?.choice.id,
                choose: { id in
                    showsModels = false
                    actions.choose(id)
                    actions.focus()
                },
                setUp: actions.openAnswers.map { open in
                    {
                        showsModels = false
                        open()
                    }
                })
        }
    }

    private func effortButton(_ pick: ChatPick) -> some View {
        let levels = pick.choice.efforts
        let current = pick.effort ?? pick.choice.standardEffort
        let bars = EffortWords.bars(current ?? "", in: levels)
        let word = current.map(EffortWords.word) ?? String(localized: "Default")
        return Button {
            (showsModels, showsCommands) = (false, false)
            showsEfforts.toggle()
        } label: {
            HStack(spacing: look.sizes.xs) {
                EffortBars(filled: bars.filled, total: bars.total)
                if !isNarrow {
                    Text(verbatim: word)
                        .font(look.font(.caption, size: 12))
                        .foregroundColor(look.colors.textPrimary)
                        .fixedSize()
                }
            }
        }
        .buttonStyle(ChatToolButtonStyle())
        .help(String(localized: "How hard the model thinks (Shift Command E for the next level)"))
        .accessibilityLabel(String(localized: "Thinking"))
        .accessibilityValue(word)
        .accessibilityIdentifier("chat.effort")
        .popover(isPresented: $showsEfforts, arrowEdge: .top) {
            ChatEffortPicker(levels: levels, standard: pick.choice.standardEffort, current: current) { level in
                showsEfforts = false
                actions.chooseEffort(level)
                actions.focus()
            }
        }
        .background {
            Button(String(localized: "Next Thinking Level")) { cycle(pick) }
                .keyboardShortcut("e", modifiers: [.command, .shift])
                .opacity(0)
                .accessibilityHidden(true)
        }
    }

    private func cycle(_ pick: ChatPick) {
        let next = EffortWords.next(after: pick.effort ?? pick.choice.standardEffort, in: pick.choice.efforts)
        actions.chooseEffort(next == pick.choice.standardEffort ? nil : next)
    }

    // MARK: - Commands

    private func commands(_ rules: CommandRulesModel) -> some View {
        ComposerCommands(rules: rules, isNarrow: isNarrow, isShown: $showsCommands,
                         toggle: {
                             (showsModels, showsEfforts) = (false, false)
                             showsCommands.toggle()
                         },
                         allowances: values.allowances, request: values.commandsRequest, shown: actions.commandsShown)
    }

    // MARK: - Where the text goes

    private func place(_ destination: ChatDestination) -> some View {
        let internet = if case .internet = destination.place { true } else { false }
        let label = Self.placeLabel(destination.place)
        let symbol = switch destination.place {
        case .thisMac: "lock.fill"
        case .program: "server.rack"
        case .internet: "globe"
        }
        return ViewThatFits(in: .horizontal) {
            ForEach(Self.placeWords(destination.place, isNarrow: isNarrow), id: \.self) { shown in
                HStack(spacing: look.sizes.xs) {
                    Image(systemName: symbol)
                    if let shown { Text(verbatim: shown).fixedSize() }
                }
            }
        }
        .font(look.font(.caption, size: 12, weight: .regular))
        .foregroundColor(internet ? look.colors.accent : look.colors.textSecondary)
        .padding(.trailing, look.sizes.xs)
        .help(words.whoGets(destination))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityHint(words.whoGets(destination))
    }

    nonisolated static func placeLabel(_ place: ChatDestination.Place) -> String {
        switch place {
        case .thisMac: String(localized: "On this Mac")
        case .program(let name):
            name.isEmpty ? String(localized: "To a program on this Mac") : String(localized: "To a program on this Mac: \(name)")
        case .internet: String(localized: "Over the internet")
        }
    }

    /// The words beside the symbol, the longest first, and nil for the symbol alone. The row takes the first that fits. The
    /// one sign that text leaves this Mac always keeps a word.
    nonisolated static func placeWords(_ place: ChatDestination.Place, isNarrow: Bool) -> [String?] {
        switch place {
        case .internet: isNarrow ? [String(localized: "Internet")] : [placeLabel(place), String(localized: "Internet")]
        case .program(let name) where !isNarrow && !name.isEmpty: [placeLabel(place), placeLabel(.program("")), nil]
        default: isNarrow ? [nil] : [placeLabel(place), nil]
        }
    }

    /// The words in the empty field. Nil while the microphone listens, because the words that it hears stand there.
    nonisolated static func hint(isBusy: Bool, isListening: Bool, idle: String) -> String? {
        guard !isListening else { return nil }
        return isBusy ? String(localized: "Press Return to ask next") : idle
    }

    // MARK: - Sending

    var canSend: Bool {
        values.blocker == nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var sendButton: some View {
        let busy = values.isBusy
        let lit = busy || canSend
        let hint = busy ? String(localized: "Stop (Esc)") : String(localized: "Send (Return)")
        return Button {
            if busy { actions.stop() } else { send() }
        } label: {
            Image(systemName: busy ? "stop.fill" : "arrow.up")
                .font(.system(size: busy ? 10 : 13, weight: .bold))
                .foregroundStyle(lit ? look.colors.background : look.colors.textTertiary)
                .frame(width: 26, height: 26)
                .background(lit ? look.colors.accent : look.colors.surfaceElevated, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(!lit)
        .help(hint)
        .accessibilityLabel(hint)
        .accessibilityIdentifier(busy ? "chat.stop" : "chat.send")
    }

    /// While the microphone listens, Return ends that and the words wait to be read.
    private func send() {
        if let dictation, dictation.isActive { dictation.press() } else { actions.send() }
    }

    private func commandReturn() {
        guard listed.isEmpty else { return perform(.listTake) }
        if let inWindow = actions.inWindow { inWindow() } else { actions.commandReturn() }
    }

    func perform(_ action: ChatKeyAction) {
        switch action {
        case .send: send()
        case .recall: actions.recall()
        case .stopOrClose:
            if !actions.escape() { actions.close?() ?? NSApp.keyWindow?.performClose(nil) }
        case .listUp: slash.move(-1, among: listed.count)
        case .listDown: slash.move(1, among: listed.count)
        case .listTake: if listed.indices.contains(slash.selected) { take(listed[slash.selected]) }
        case .listClose:
            slash.close()
            actions.typedThing(nil)
        case .takeNext: actions.takeNext()
        case .newline, .nextControl, .previousControl, .standard: break
        }
    }
}

/// The words in the empty field. It watches the microphone, which takes their place while it listens.
private struct FieldHint: View {
    let isBusy: Bool
    let idle: String
    let dictation: ChatDictation?

    var body: some View {
        if let dictation { Watching(isBusy: isBusy, idle: idle, dictation: dictation) }
        else { Words(text: ChatComposer.hint(isBusy: isBusy, isListening: false, idle: idle)) }
    }

    private struct Watching: View {
        let isBusy: Bool
        let idle: String
        @ObservedObject var dictation: ChatDictation

        var body: some View { Words(text: ChatComposer.hint(isBusy: isBusy, isListening: dictation.isActive, idle: idle)) }
    }

    private struct Words: View {
        @Environment(\.assistantLook) private var look
        let text: String?

        var body: some View {
            if let text {
                Text(verbatim: text)
                    .font(.system(size: 14))
                    .foregroundColor(look.colors.textTertiary)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }
}

/// The button that opens what the chat may do. It watches the levels, so that its count follows a press.
private struct ComposerCommands: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var rules: CommandRulesModel
    let isNarrow: Bool
    @Binding var isShown: Bool
    let toggle: () -> Void
    let allowances: Set<String>
    let request: Int
    let shown: () async -> Void

    var body: some View {
        if !rules.presets.isEmpty { button }
    }

    private var button: some View {
        let count = rules.rules.allowed(in: rules.catalog).count
        return Button(action: toggle) {
            HStack(spacing: look.sizes.xs) {
                Image(systemName: "bolt")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(count > 0 ? look.colors.accent : look.colors.textSecondary)
                if !isNarrow {
                    Text("Commands")
                        .font(look.font(.caption, size: 12))
                        .foregroundColor(look.colors.textPrimary)
                        .fixedSize()
                }
            }
        }
        .buttonStyle(ChatToolButtonStyle())
        .keyboardShortcut("k", modifiers: [.command, .shift])
        .help(String(localized: "What the chat may do (Shift Command K). Without a question: \(count)."))
        .accessibilityLabel(String(localized: "Commands"))
        .accessibilityValue(String(localized: "\(count) run without a question"))
        .accessibilityIdentifier("chat.commands")
        .popover(isPresented: $isShown, arrowEdge: .top) {
            ChatCommandPicker(model: rules, inChat: allowances)
                .task { await shown() }
        }
        .onChange(of: request) { isShown = true }
    }
}

/// Chips side by side, and on the next line when there is no more room.
private struct ChatChipRows: Layout {
    let spacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = frames(in: proposal.width ?? .infinity, subviews)
        return CGSize(width: proposal.width ?? frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, frame) in zip(subviews, frames(in: bounds.width, subviews)) {
            view.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                       proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(in width: CGFloat, _ subviews: Subviews) -> [CGRect] {
        var at = CGPoint.zero
        var line: CGFloat = 0
        return subviews.map { view in
            var size = view.sizeThatFits(.unspecified)
            size.width = min(size.width, width)
            if at.x > 0, at.x + size.width > width {
                at = CGPoint(x: 0, y: at.y + line + spacing)
                line = 0
            }
            let frame = CGRect(origin: at, size: size)
            at.x += size.width + spacing
            line = max(line, size.height)
            return frame
        }
    }
}

