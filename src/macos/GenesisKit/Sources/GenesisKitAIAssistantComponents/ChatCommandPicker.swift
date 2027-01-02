// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatCommandPicker.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatCommandPicker.swift
//
//  Every command that a chat can do, and how far each one is allowed. The chips allow a preset as a whole. The same
//  list can stand in the settings of the app.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatCommandPicker: View {
    @ObservedObject var model: CommandRulesModel
    /// What was allowed for the open chat on a card.
    var inChat: Set<String>
    @State private var listHeight: CGFloat = 0
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words

    public static let width: CGFloat = 400
    private static let height: CGFloat = 520

    public init(model: CommandRulesModel, inChat: Set<String> = []) {
        self.model = model
        self.inChat = inChat
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Commands")
                    .font(look.font(.headline, size: 14))
                    .foregroundColor(look.colors.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Text("What the chat may do when you ask. Click a group to allow all its commands.")
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, look.sizes.md)
            .padding(.top, look.sizes.md)
            ChatPresetChips(model: model)
                .padding(look.sizes.md)
            Rectangle().fill(look.colors.glassBorder).frame(height: 1)
            ScrollView {
                ChatCommandRows(model: model, inChat: inChat)
                    .padding(.horizontal, look.sizes.md)
                    .padding(.vertical, look.sizes.sm)
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { listHeight = $0 }
            }
            .frame(height: min(max(listHeight, 120), Self.height - 190))
            Rectangle().fill(look.colors.glassBorder).frame(height: 1)
            ChatCommandFoot(model: model, inChat: inChat)
                .padding(look.sizes.md)
        }
        .frame(width: Self.width)
        .background(look.colors.surface)
        .preferredColorScheme(look.scheme)
    }
}

/// The whole list for a page that scrolls by itself.
public struct ChatCommandList: View {
    @ObservedObject var model: CommandRulesModel
    @Environment(\.assistantLook) private var look

    public init(model: CommandRulesModel) { self.model = model }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.md) {
            ChatPresetChips(model: model)
            ChatCommandRows(model: model)
            ChatCommandFoot(model: model)
        }
    }
}

public struct ChatPresetChips: View {
    @ObservedObject var model: CommandRulesModel
    @Environment(\.assistantLook) private var look

    public init(model: CommandRulesModel) { self.model = model }

    public var body: some View {
        ChatFlow(spacing: look.sizes.sm) {
            ForEach(model.presets.filter { model.catalog.canAllow($0) }) { preset in chip(preset) }
        }
    }

    private func chip(_ preset: CommandPreset) -> some View {
        let coverage = model.rules.coverage(of: preset, in: model.catalog)
        let (mark, state): (String, String) = switch coverage {
        case .none: ("plus.circle", String(localized: "not allowed"))
        case .some: ("circle.lefthalf.filled", String(localized: "partly allowed"))
        case .all: ("checkmark.circle.fill", String(localized: "allowed"))
        }
        let isOn = coverage == .all
        return Button { model.toggle(preset) } label: {
            HStack(spacing: look.sizes.xs) {
                Image(systemName: preset.symbol).font(.system(size: 11, weight: .semibold))
                Text(verbatim: preset.title).font(look.font(.caption, size: 12))
                Image(systemName: mark)
                    .font(.system(size: 11))
                    .foregroundColor(coverage == .none ? look.colors.textTertiary : look.colors.accent)
            }
            .foregroundColor(look.colors.textPrimary)
            .padding(.horizontal, 10)
            .frame(height: 28)
            .background(isOn ? look.colors.accentSubtle : look.colors.surface, in: Capsule(style: .circular))
            .overlay(Capsule(style: .circular)
                .strokeBorder(coverage == .none ? look.colors.glassBorder : look.colors.accent.opacity(isOn ? 0.7 : 0.4),
                              lineWidth: 1))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .help(preset.words)
        .accessibilityLabel(preset.title)
        .accessibilityValue(state)
        .accessibilityHint(preset.words)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

private struct ChatCommandRows: View {
    @ObservedObject var model: CommandRulesModel
    var inChat: Set<String> = []
    @Environment(\.assistantLook) private var look

    var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.md) {
            ForEach(model.presets) { preset in
                VStack(alignment: .leading, spacing: look.sizes.xxs) {
                    Text(verbatim: preset.title)
                        .font(look.font(.caption, size: 11, weight: .semibold))
                        .foregroundColor(look.colors.textSecondary)
                        .accessibilityAddTraits(.isHeader)
                        .padding(.bottom, look.sizes.xxs)
                    ForEach(model.catalog.abouts(of: preset)) { row($0) }
                }
            }
        }
    }

    private func row(_ about: CommandAbout) -> some View {
        let level = model.rules.level(of: about)
        let isInChat = level == .ask && inChat.contains(about.id)
        let missing = model.rules.missing[about.id]
        let origin = missing != nil ? nil
            : isInChat ? String(localized: "Allowed in this chat") : CommandShown.origin(of: about, in: model.rules, catalog: model.catalog)
        return HStack(alignment: .top, spacing: look.sizes.sm) {
            Image(systemName: about.symbol)
                .font(.system(size: 13))
                .foregroundColor(level == .off ? look.colors.textTertiary : look.colors.textSecondary)
                .frame(width: 20, height: 18)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: about.title)
                    .font(look.font(.body, size: 13))
                    .foregroundColor(level == .off ? look.colors.textSecondary : look.colors.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                Text(verbatim: about.words)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let missing {
                    Text(verbatim: missing)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.warning)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let origin {
                    Text(verbatim: origin)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(isInChat ? look.colors.accent : look.colors.textTertiary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            levelMenu(about, level: level).disabled(missing != nil)
        }
        .padding(.vertical, look.sizes.xs)
    }

    private func levelMenu(_ about: CommandAbout, level: CommandLevel) -> some View {
        let levels = CommandLevel.allCases.filter { $0 <= about.ceiling }.reversed()
        let help = about.ceiling < .always
            ? String(localized: "This one always asks first. It cannot run without a card.")
            : CommandShown.meaning(level)
        return Menu {
            Picker(about.title, selection: Binding(get: { level }, set: { model.set($0, of: about) })) {
                ForEach(Array(levels), id: \.self) { Text(verbatim: CommandShown.word($0)).tag($0) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            HStack(spacing: look.sizes.xs) {
                Text(verbatim: CommandShown.word(level)).font(look.font(.caption, size: 12))
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 8, weight: .bold))
            }
            .foregroundColor(level == .always ? look.colors.accent : level == .ask ? look.colors.textPrimary : look.colors.textTertiary)
            .frame(width: 66, alignment: .trailing)
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(ChatToolButtonStyle())
        .fixedSize()
        .help(help)
        .accessibilityLabel(String(localized: "Permission for \(about.title)"))
        .accessibilityValue(CommandShown.word(level))
    }
}

private struct ChatCommandFoot: View {
    @ObservedObject var model: CommandRulesModel
    var inChat: Set<String> = []
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.md) {
            Text(verbatim: words.commandsPromise)
                .font(look.font(.caption, size: 11, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(String(localized: "Reset")) { model.reset() }
                .controlSize(.small)
                .disabled(model.rules.entries.isEmpty && inChat.isEmpty)
                .help(String(localized: "Go back to the standard permissions"))
        }
    }
}
