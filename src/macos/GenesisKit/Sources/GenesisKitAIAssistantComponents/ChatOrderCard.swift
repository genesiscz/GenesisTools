// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatOrderCard.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatOrderCard.swift
//
//  What an answer offers to do, or did. The card shows each target as it will be used: the whole address or path, so
//  that nothing happens that the person did not read.
//

import GenesisKitAIBorder
import SwiftUI

/// What a press on a card asks for. An empty value does nothing.
public struct ChatOrderActions {
    public var perform: (UUID, [Int], CommandGrant) -> Void = { _, _, _ in }
    public var refuse: (UUID) -> Void = { _ in }
    /// Nil: nothing can be taken back, and no row offers it.
    public var undo: ((UUID, Int) -> Void)?
    /// Writes the rule first, then does it. Nil: the app keeps no rules, and the menu does not offer it.
    public var allowAlways: ((UUID, [Int]) -> Void)?
    /// Allows a whole preset, does what the card shows and opens the list, where every line of the preset stands.
    public var allowPreset: ((UUID, [Int]) -> Void)?
    /// Whether the card can be seen, for the key that runs it.
    public var visible: (UUID, Bool) -> Void = { _, _ in }
    /// Runs the line of a card of its own as it stands in its field.
    public var runLine: (UUID, String, CommandGrant) -> Void = { _, _, _ in }
    /// Ends what runs now.
    public var stop: () -> Void = {}

    public init() {}
}

public struct ChatOrderCard: View {
    let order: ChatOrder
    /// What the command of the order is. Nil: the card offers no way around itself and names no group.
    let about: CommandAbout?
    let screens: PluginScreens
    let catalog: CommandCatalog
    private let givenTicks: ChatTicks?
    @State private var ownTicks = ChatTicks()
    /// For a card that a plug-in draws and the app gave no ticks for: a key runs nothing of it.
    @State private var noKeyTicks = ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false })
    /// The newest card that waits gets Command-Return.
    let takesReturn: Bool
    let actions: ChatOrderActions

    @State private var width: CGFloat = 560
    @FocusState private var field: ChatDraftField?
    @Environment(\.assistantLook) private var look

    public init(order: ChatOrder, about: CommandAbout?, screens: PluginScreens = PluginScreens(), ticks: ChatTicks? = nil,
         takesReturn: Bool = false, catalog: CommandCatalog = CommandCatalog([]),
         actions: ChatOrderActions = ChatOrderActions()) {
        self.order = order
        self.about = about
        self.screens = screens
        givenTicks = ticks
        self.takesReturn = takesReturn
        self.catalog = catalog
        self.actions = actions
    }

    private var ticks: ChatTicks { givenTicks ?? ownTicks }
    private var isNarrow: Bool { width < 460 }

    public var body: some View {
        if let own = screens.card(for: order, ticks: givenTicks ?? noKeyTicks, actions: actions) {
            own
        } else {
            plain
        }
    }

    private var plain: some View {
        VStack(alignment: .leading, spacing: 0) {
            head
            if !isRefused {
                ForEach(Array(targets.enumerated()), id: \.offset) { index, target in
                    line
                    ChatOrderRow(target: target, screens: screens, symbol: symbol, isChoice: isChoice,
                                 isNarrow: isNarrow, mixes: mixes, isSheet: isSheet,
                                 isTicked: hasBoxes ? chosen.contains(index) : nil,
                                 tick: { toggle(index) },
                                 draft: draft, edit: edit, field: $field,
                                 run: { actions.perform(orderID, [index], .once) },
                                 undo: actions.undo.map { undo in { undo(orderID, index) } })
                }
                if isWaiting {
                    line
                    footer
                }
            }
        }
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.lg))
        .overlay(RoundedRectangle(cornerRadius: look.corners.lg)
            .stroke(isWaiting ? look.colors.accent.opacity(0.45) : look.colors.glassBorder, lineWidth: 1))
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .onScrollVisible(threshold: 0.3) { actions.visible(orderID, $0) }
        .focusable(isWaiting)
        // Escape leaves a field first, so that it never throws a draft away while it is typed.
        .onExitCommand { if field != nil { field = nil } else if isWaiting { actions.refuse(orderID) } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(isWaiting ? String(localized: "Waiting for you: \(title)") : title)
        .accessibilityIdentifier("chat.order")
    }

    private var line: some View {
        Rectangle().fill(look.colors.glassBorder).frame(height: 1).accessibilityHidden(true)
    }

    private var head: some View {
        HStack(spacing: look.sizes.sm) {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(isRefused ? look.colors.textSecondary : look.colors.accent)
                .frame(width: 22, height: 22)
                .background(isRefused ? look.colors.surfaceElevated : look.colors.accentSubtle, in: Circle())
                .accessibilityHidden(true)
            Text(verbatim: title)
                .font(look.font(.headline, size: 13.5))
                .foregroundColor(isRefused ? look.colors.textSecondary : look.colors.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: look.sizes.sm)
            if isRefused {
                Text("Not done")
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
            } else if let preset = catalog.presets.first(where: { $0.id == about?.preset }), !isNarrow {
                Text(verbatim: preset.title)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, 10)
    }

    private var footer: some View {
        let buttons = HStack(spacing: look.sizes.sm) {
            Button(String(localized: "Not Now")) { actions.refuse(orderID) }
                .buttonStyle(ChatOrderButtonStyle())
                .help(String(localized: "Do nothing (Esc)"))
            HStack(spacing: 1) {
                if !isChoice || hasBoxes {
                    Button { actions.perform(orderID, chosen, .once) } label: {
                        HStack(spacing: look.sizes.sm) {
                            Text(verbatim: primaryWords)
                            if takesReturn {
                                Text(verbatim: "⌘↩")
                                    .font(look.font(.caption, size: 11))
                                    .opacity(0.65)
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                    .buttonStyle(ChatOrderButtonStyle(isMain: true, joins: permissions.isEmpty ? nil : .trailing))
                    .help(takesReturn ? String(localized: "\(primaryWords) (Command Return)") : primaryWords)
                    .accessibilityLabel(primaryWords)
                    .disabled(chosen.isEmpty)
                }
                if !permissions.isEmpty { permissionMenu }
            }
        }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: look.sizes.sm) {
                if hasBoxes { boxLine }
                Spacer(minLength: 0)
                buttons
            }
            VStack(alignment: .leading, spacing: look.sizes.sm) {
                if hasBoxes { boxLine }
                buttons.frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, 10)
    }

    private var boxLine: some View {
        let isAll = chosen.count == offered.count
        return HStack(spacing: look.sizes.sm) {
            Text("\(chosen.count) of \(offered.count) selected")
                .font(look.font(.caption, size: 12, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .monospacedDigit()
                .fixedSize()
            ChatLinkButton(title: isAll ? String(localized: "Select None") : String(localized: "Select All")) {
                setAll(!isAll)
            }
            .fixedSize()
        }
    }

    private var primaryWords: String {
        guard var action = offered.first.map({ targets[$0].action }) else { return "" }
        if let draft = draft { action = .draft(draft) }
        let verb = ChatOrderWords.verb(action, own: screens.words(for: action))
        if mixes {
            return chosen.count > 1 ? String(localized: "Open \(chosen.count)") : verb
        }
        if hasBoxes, chosen.count > 1 {
            let isPages = chosen.allSatisfy { if case .openPage = targets[$0].action { true } else { false } }
            return isPages ? String(localized: "Open \(chosen.count) Pages") : String(localized: "Open \(chosen.count)")
        }
        return !hasBoxes && offered.count > 1 ? String(localized: "\(verb) All") : verb
    }

    enum Permission: Equatable { case chat, always, preset(String) }

    /// Only what the app can do is offered.
    private var permissions: [Permission] {
        Self.permissions(for: order, about: about, catalog: catalog).filter { permission in
            switch permission {
            case .chat: true
            case .always: actions.allowAlways != nil
            case .preset: actions.allowPreset != nil
            }
        }
    }

    private var permissionMenu: some View {
        Menu {
            ForEach(Array(permissions.enumerated()), id: \.offset) { _, permission in
                switch permission {
                case .chat:
                    Button(String(localized: "Allow in This Chat")) { actions.perform(orderID, chosen, .chat) }
                case .always:
                    Button(String(localized: "Always Allow “\(about?.title ?? "")”")) { actions.allowAlways?(orderID, chosen) }
                case .preset(let title):
                    Button(String(localized: "Allow All \(title) Commands")) {
                        // Of a choice with nothing ticked, which one is meant is still to be said.
                        actions.allowPreset?(orderID, chosen)
                    }
                }
            }
        } label: {
            Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold))
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(ChatOrderButtonStyle(isMain: !isChoice || hasBoxes, joins: isChoice && !hasBoxes ? nil : .leading))
        .fixedSize()
        .help(String(localized: "Allow it without a card"))
        .accessibilityLabel(String(localized: "Permission options"))
    }
}

/// Everything that the card reads from an order stands here, so a change of the types of a command is made in one place.
extension ChatOrderCard {
    private var orderID: UUID { order.id }
    private var targets: [CommandTarget] { order.targets }
    private var isChoice: Bool { order.isChoice }
    private var mixes: Bool { order.mixesKinds }
    private var isSheet: Bool { order.showsFiles }
    private var offered: [Int] { targets.indices.filter { targets[$0].state == .offered } }
    private var isWaiting: Bool { !offered.isEmpty }
    /// Nothing of it was wanted.
    private var isRefused: Bool { targets.allSatisfy { $0.state == .refused } }
    private var isFlagged: Bool { offered.contains { targets[$0].warning != nil } }
    private var symbol: String { about?.symbol ?? (mixes ? "arrow.uturn.forward" : isSheet ? "tablecells" : "bolt") }
    private var title: String {
        ChatOrderWords.title(of: order, takesSeveral: hasBoxes, catalog: catalog,
                             own: order.targets.first.flatMap { screens.words(for: $0.action) })
    }
    /// Pages can be ticked, to open some of them.
    private var hasBoxes: Bool { ticks.hasBoxes(order) }
    /// What the main button acts on.
    private var chosen: [Int] { ticks.ticked(order) }
    private var draft: Draft? { ticks.draft(of: order) }
    private func toggle(_ index: Int) { ticks.toggle(index, of: order) }
    private func setAll(_ isOn: Bool) { ticks.setAll(isOn, of: order) }
    private func edit(_ draft: Draft) { ticks.edit(draft, of: order) }

    /// An address that is flagged is asked about every time, so it offers no way around that.
    static func permissions(for order: ChatOrder, about: CommandAbout?, catalog: CommandCatalog) -> [Permission] {
        let waiting = order.targets.filter { $0.state == .offered }
        guard let about, !waiting.isEmpty, !waiting.contains(where: { $0.warning != nil }) else { return [] }
        var list: [Permission] = about.ceiling == .always && !order.isChoice ? [.chat, .always] : []
        if let preset = catalog.presets.first(where: { $0.id == about.preset }), catalog.canAllow(preset) {
            list.append(.preset(preset.title))
        }
        return list
    }
}

/// One thing that the command would act on.
private struct ChatOrderRow: View {
    let target: CommandTarget
    let screens: PluginScreens
    let symbol: String
    let isChoice: Bool
    let isNarrow: Bool
    /// The card holds several kinds of things, so each row shows the symbol of its own.
    let mixes: Bool
    /// The rows are files to save.
    let isSheet: Bool
    /// Nil when the card has no boxes.
    let isTicked: Bool?
    let tick: () -> Void
    let draft: Draft?
    let edit: (Draft) -> Void
    let field: FocusState<ChatDraftField?>.Binding
    let run: () -> Void
    let undo: (() -> Void)?

    @State private var showsAll = false
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var assistantWords

    private static let longest = 320

    private var own: ChatOrderWords.Own? { screens.words(for: target.action) }

    var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if let warning = target.warning, target.state == .offered {
                Label { Text(verbatim: warning).fixedSize(horizontal: false, vertical: true) } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                }
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.warning)
            }
            if let draft, isEditable {
                ChatDraftFields(draft: draft, edit: edit, focus: field)
            } else {
                HStack(alignment: .top, spacing: look.sizes.md) {
                    if let isTicked { box(isTicked) }
                    if mixes { kind } else { picture }
                    words
                    if isChoice, !isNarrow { choiceButton }
                }
            }
            // With boxes the main button opens one page as well, so a narrow row needs none of its own.
            if isChoice, isNarrow, isTicked == nil, target.state == .offered {
                choiceButton.frame(maxWidth: .infinity, alignment: .trailing)
            }
            status
        }
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, 10)
        .background {
            if isTicked == true, target.state == .offered { Rectangle().fill(look.colors.accentSubtle.opacity(0.5)) }
        }
        .contentShape(Rectangle())
        .onTapGesture { if isTicked != nil, target.state == .offered { tick() } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(ChatOrderWords.oneLine(target.title))
    }

    /// A draft is changed until it was opened or refused.
    private var isEditable: Bool {
        switch target.state {
        case .offered, .failed: true
        default: false
        }
    }

    private var rowHeight: CGFloat { mixes ? 34 : isNarrow ? 38 : 48 }

    private var kind: some View {
        Image(systemName: ChatOrderWords.symbol(target.action, own: own))
            .font(.system(size: 14))
            .foregroundColor(look.colors.textSecondary)
            .frame(width: 34, height: 34)
            .background(look.colors.surfaceElevated, in: RoundedRectangle(cornerRadius: look.corners.sm))
            .accessibilityHidden(true)
    }

    /// A row that was opened keeps the space, so the pictures stay in one column.
    private func box(_ isTicked: Bool) -> some View {
        let waits = target.state == .offered
        // lint-rules-ignore: short list (the things of one card, at most 10)
        return Button(action: tick) {
            Image(systemName: isTicked ? "checkmark.square.fill" : "square")
                .font(.system(size: 16, weight: .medium))
                .foregroundColor(isTicked ? look.colors.accent : look.colors.textSecondary)
                .frame(width: 24, height: rowHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!waits)
        .opacity(waits ? 1 : 0)
        .help(isTicked ? assistantWords.leaveOut : assistantWords.takeToo)
        .accessibilityHidden(!waits)
        .accessibilityLabel(ChatOrderWords.oneLine(target.title))
        .accessibilityValue(isTicked ? String(localized: "Selected") : String(localized: "Not selected"))
        .accessibilityAddTraits(.isToggle)
    }

    @ViewBuilder
    private var choiceButton: some View {
        if target.state == .offered {
            let verb = ChatOrderWords.verb(target.action, own: own)
            Button(verb, action: run)
                .buttonStyle(ChatOrderButtonStyle(isMain: isTicked == nil))
                .accessibilityLabel(String(localized: "\(verb) \(ChatOrderWords.oneLine(target.title))"))
        }
    }

    @ViewBuilder
    private var picture: some View {
        let size = CGSize(width: isNarrow ? 56 : 72, height: isNarrow ? 38 : 48)
        Group {
            if let picture = screens.picture(of: target) {
                picture
            } else {
                Image(systemName: fileSymbol ?? symbol)
                    .font(.system(size: 17))
                    .foregroundColor(look.colors.textSecondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(look.colors.surfaceElevated, in: RoundedRectangle(cornerRadius: look.corners.sm))
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: look.corners.sm))
        .accessibilityHidden(true)
    }

    private var fileSymbol: String? {
        switch target.action {
        case .save, .draft: ChatOrderWords.symbol(target.action)
        default: nil
        }
    }

    /// In a card of several kinds, a folder is named by what happens with it.
    private var heading: String {
        guard mixes else { return target.title }
        switch target.action {
        case .openInEditor, .openTerminal: return ChatOrderWords.title(of: target.action, command: nil)
        default: return target.title
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: look.sizes.xs) {
                if let number = target.number {
                    Text(verbatim: "\(number)")
                        .font(look.font(.mono, size: 10.5, weight: .bold))
                        .foregroundColor(look.colors.accent)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(look.colors.accentSubtle, in: Capsule())
                }
                Text(verbatim: ChatOrderWords.oneLine(heading))
                    .font(look.font(.body, size: 13, weight: .medium))
                    .foregroundColor(look.colors.textPrimary)
                    // A row whose title is its whole address or path shows it here only, so it is not cut.
                    .lineLimit(target.detail == target.title && !look.foldsLongPaths ? nil : 2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            detail
            if let seen = ChatOrderWords.seen(target, words: assistantWords) {
                Text(verbatim: seen)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Text to copy or to save reads as text. An address and a path read letter by letter.
    private var isProse: Bool {
        switch target.action {
        case .copy(let words): !words.hasPrefix("http") && target.detail.contains(" ")
        case .save, .draft: true
        default: false
        }
    }

    /// An address or a path is never cut. Only a long text to copy is folded, and opens in full.
    @ViewBuilder
    private var detail: some View {
        if isSheet, case .save(let text, let name) = target.action {
            file(text, name: name)
        } else if !target.detail.isEmpty, target.detail != target.title {
            let parts = ChatOrderWords.detail(target.detail)
            let isLong = (isProse || look.foldsLongPaths) && target.detail.count > Self.longest && parts.host.isEmpty
            Text("\(Text(verbatim: parts.before))\(Text(verbatim: parts.host).foregroundStyle(look.colors.textPrimary).bold())\(Text(verbatim: parts.after))")
                .font(isProse ? look.font(.body, size: 12) : look.font(.mono, size: 11.5, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .lineSpacing(2)
                .lineLimit(isLong && !showsAll ? 4 : nil)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if isLong {
                ChatLinkButton(title: showsAll ? String(localized: "Show less") : String(localized: "Show all")) {
                    showsAll.toggle()
                }
            }
        }
    }

    /// Its name, and its first lines as they will be in the file.
    private func file(_ text: String, name: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            if name != heading {
                Text(verbatim: name)
                    .font(look.font(.mono, size: 11.5, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 1) {
                ForEach(Array(ChatOrderWords.preview(text).enumerated()), id: \.offset) { _, line in
                    Text(verbatim: line)
                        .font(look.font(.mono, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textTertiary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(look.sizes.sm)
            .background(look.colors.surfaceElevated, in: RoundedRectangle(cornerRadius: look.corners.sm))
            .textSelection(.enabled)
        }
    }

    @ViewBuilder
    private var status: some View {
        switch target.state {
        case .offered:
            EmptyView()
        case .running:
            HStack(spacing: look.sizes.sm) {
                ProgressView().controlSize(.small).scaleEffect(0.8).frame(width: 16, height: 16)
                Text("Working…")
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
            }
        case .done(let time, let grant, let undoAction):
            receipt(symbol: "checkmark.circle.fill", tint: look.colors.success,
                    words: ChatOrderWords.receipt(target.action, at: time, own: own), note: ChatOrderWords.grant(grant)) {
                if undoAction != nil, let undo {
                    Button(String(localized: "Undo"), action: undo).buttonStyle(ChatOrderButtonStyle())
                }
                if ChatOrderWords.repeats(target.action, own: own) {
                    Button(ChatOrderWords.again(target.action, own: own), action: run).buttonStyle(ChatOrderButtonStyle())
                }
            }
        case .undone:
            receipt(symbol: "arrow.uturn.backward.circle", tint: look.colors.textSecondary,
                    words: String(localized: "Undone"), note: nil) { EmptyView() }
        case .refused:
            receipt(symbol: "minus.circle", tint: look.colors.textSecondary,
                    words: String(localized: "Not done"), note: nil) { EmptyView() }
        case .failed(let reason):
            receipt(symbol: "exclamationmark.circle.fill", tint: look.colors.error, words: reason, note: nil) {
                Button(String(localized: "Try Again"), action: run).buttonStyle(ChatOrderButtonStyle())
            }
        }
    }

    private func receipt(symbol: String, tint: Color, words: String, note: String?,
                         @ViewBuilder buttons: () -> some View) -> some View {
        let text = HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
            Image(systemName: symbol).foregroundColor(tint).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: words)
                    .font(look.font(.caption, size: 12))
                    .foregroundColor(look.colors.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                if let note {
                    Text(verbatim: note)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textTertiary)
                }
            }
        }
        .accessibilityElement(children: .combine)
        let row = HStack(spacing: look.sizes.sm) { buttons() }
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: look.sizes.sm) {
                text.fixedSize()
                Spacer(minLength: 0)
                row
            }
            VStack(alignment: .leading, spacing: look.sizes.sm) {
                text
                row.frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
    }
}

/// A button of a card: the one that does it has the accent.
public struct ChatOrderButtonStyle: ButtonStyle {
    var isMain = false
    /// The side that touches the button next to it.
    var joins: HorizontalEdge?

    public init(isMain: Bool = false, joins: HorizontalEdge? = nil) {
        self.isMain = isMain
        self.joins = joins
    }

    public func makeBody(configuration: Configuration) -> some View {
        Face(configuration: configuration, isMain: isMain, joins: joins)
    }

    private struct Face: View {
        let configuration: Configuration
        let isMain: Bool
        let joins: HorizontalEdge?
        @State private var hovered = false
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.assistantLook) private var look

        var body: some View {
            let lit = hovered || configuration.isPressed
            let round = look.corners.sm
            let shape = UnevenRoundedRectangle(
                topLeadingRadius: joins == .leading ? 0 : round, bottomLeadingRadius: joins == .leading ? 0 : round,
                bottomTrailingRadius: joins == .trailing ? 0 : round, topTrailingRadius: joins == .trailing ? 0 : round)
            configuration.label
                .font(look.font(.caption, size: 12))
                .foregroundStyle(isMain ? look.colors.background : look.colors.textPrimary)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, isMain ? look.sizes.md : 10)
                .frame(minWidth: 26, minHeight: 26, maxHeight: 26)
                .background(isMain ? (lit ? look.colors.accentGlow : look.colors.accent)
                                   : (lit ? look.colors.glassHighlight : look.colors.glassFill), in: shape)
                .contentShape(Rectangle())
                .opacity(isEnabled ? 1 : 0.5)
                .onHover { hovered = $0 }
        }
    }
}
