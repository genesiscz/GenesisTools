import GenesisKit
import GenesisKitAIAssistant
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import SwiftUI

// The assistant's page: one entry per building block of GenesisKitAIAssistantComponents, in the group "Assistant". Every chat,
// name and number in it is invented, and no model is asked.

/// The question field with its own text, and the microphone beside it when there is a dictation.
private struct CatalogQuestionField: View {
    let dictation: ChatDictation?
    @State private var text = ""
    @State private var height = ChatField.lineHeight

    var body: some View {
        DictationField(isDraftEmpty: text.isEmpty, dictation: dictation) {
            ChatField(text: $text, height: $height, perform: { _ in }, voice: dictation?.fieldVoice)
                .frame(height: height)
        }
        .padding(10)
        .frame(width: 420)
        .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
    }
}

/// The composer with its own text.
private struct CatalogComposer: View {
    var values = ChatComposer.Values()
    var actions = ChatComposer.Actions()
    @State private var draft = ""

    var body: some View {
        ChatComposer(draft: $draft, values: values, actions: actions)
    }
}

/// An invented microphone: it opens nothing and hears nothing.
private final class CatalogListener: DictationListening {
    func allowed() async -> Bool { true }
    func start() async throws -> AsyncStream<[DictationReading]> { AsyncStream { $0.finish() } }
    func stop() async {}
    func cancel() {}
}

@MainActor
extension KitCatalog {
    static var assistantEntries: [CatalogEntry] {
        [chatSources, chatGap, chatLink, chatQuestionField, chatReadAloud, chatButtons, chatStarters, chatNext, chatCards,
         chatSteps, chatDrafts, chatPickers, chatFooter, chatSlash, chatList, chatOrders, chatHandover, chatCommands, chatProposal,
         chatMessages, chatFind, chatComposer, chatWaiting, chatDeleted, chatSmall, chatWindows]
    }

    static var chatSources: CatalogEntry {
        CatalogEntry(id: "chat-sources", group: "Assistant", name: "Chat sources",
            summary: "The sources behind an answer, as numbered cards with their picture. The cited ones come first.",
            source: "GenesisKitAIAssistantComponents/ChatSourcesView.swift", isNew: true,
            critique: ["More than six cards push the answer out of view, so the rest wait behind a button.", "A card without a picture keeps its place, so the row stays level."],
            looks: [.classic],
            sections: [CatalogSection("Cards", flow: .column, [
                CatalogVariant("Plain", props: "answer, sources") {
                    ChatSourcesView(answer: assistantAnswer, sources: assistantSources).frame(width: 520)
                },
                CatalogVariant("With a plug-in screen", props: "screens: picture and badge") {
                    ChatSourcesView(answer: assistantAnswer, sources: assistantSources,
                                    screens: PluginScreens([CatalogPageScreen()])).frame(width: 520)
                },
            ])])
    }

    static var chatGap: CatalogEntry {
        let stored = ChatOutline(characters: 240, sources: 3, cited: 2)
        let question = ChatOutline(question: "Where is the boat ticket?")
        return CatalogEntry(id: "chat-gap", group: "Assistant", name: "Waiting answer",
            summary: "The place of a stored answer while it is read, with about its size, so nothing jumps when it comes.",
            source: "GenesisKitAIAssistantComponents/ChatSkeleton.swift", isNew: true,
            critique: ["The light stops with Reduce Motion, and assistantStillLight stops it for a picture."],
            looks: [.classic],
            sections: [CatalogSection("Places", flow: .column, [
                CatalogVariant("Plain", props: "message") {
                    ChatGapView(message: stored).environment(\.assistantStillLight, true).frame(width: 520)
                },
                CatalogVariant("A question, plain", props: "message") { ChatGapView(message: question).frame(width: 520) },
                CatalogVariant("A question as the app draws it", props: "question:") {
                    ChatGapView(message: question) { text in
                        Text(verbatim: text).padding(10).background(KitHue.care.ink.opacity(0.2), in: Capsule())
                    }
                    .frame(width: 520)
                },
            ])])
    }

    static var chatLink: CatalogEntry {
        CatalogEntry(id: "chat-link", group: "Assistant", name: "Chat link button",
            summary: "A small button under a list that reads as a link.",
            source: "GenesisKitAIAssistantComponents/ChatLinkButton.swift", isNew: true,
            critique: ["Its words say what comes, such as how many more."], looks: [.classic],
            sections: [CatalogSection("Link", [
                CatalogVariant("Plain", props: "title, action") { ChatLinkButton(title: "Show 3 more") {} },
                CatalogVariant("In a look of the app", props: ".environment(\\.assistantLook, …)") {
                    ChatLinkButton(title: "Show 3 more") {}.environment(\.assistantLook, AssistantLook(colors: catalogColors))
                },
            ])])
    }

    static var chatQuestionField: CatalogEntry {
        CatalogEntry(id: "chat-field", group: "Assistant", name: "Question field",
            summary: "The field for a question: Return sends, Shift-Return is a new line, files and pictures can be pasted or dropped.",
            source: "GenesisKitAIAssistantComponents/ChatField.swift", isNew: true,
            critique: ["The field has no placeholder, so a host writes one behind it."], looks: [.classic],
            sections: [CatalogSection("Field", flow: .column, [
                CatalogVariant("Plain", props: "text, height, perform") { CatalogQuestionField(dictation: nil) },
                CatalogVariant("With a microphone", props: "DictationField(isDraftEmpty:, dictation:)") {
                    CatalogQuestionField(dictation: ChatDictation(listener: CatalogListener()))
                },
            ])])
    }

    static var chatReadAloud: CatalogEntry {
        CatalogEntry(id: "chat-read-aloud", group: "Assistant", name: "Read Aloud",
            summary: "The button under an answer that a voice of macOS reads, and stops.",
            source: "GenesisKitAIAssistantComponents/ChatVoiceViews.swift", isNew: true,
            critique: ["A language without a voice says so beside the button."], looks: [.classic],
            sections: [CatalogSection("Button", [
                CatalogVariant("Plain", props: "reading") { ReadAloudButton(reading: ChatReading(isReading: false) {}) },
                CatalogVariant("Reading", props: "isReading: true") { ReadAloudButton(reading: ChatReading(isReading: true) {}) },
                CatalogVariant("No voice", props: "missing:") {
                    HStack {
                        ReadAloudButton(reading: ChatReading(isReading: false, missing: "This Mac has no voice for Icelandic.") {})
                    }
                },
            ])])
    }

    static var chatButtons: CatalogEntry {
        CatalogEntry(id: "chat-buttons", group: "Assistant", name: "Chat buttons",
            summary: "A symbol in a square that is easy to hit, and the label of an action under an answer.",
            source: "GenesisKitAIAssistantComponents/ChatIcon.swift · GenesisKitAIAssistantComponents/ChatActionLabel.swift"
                + " · GenesisKitAIAssistantComponents/ChatToolButtonStyle.swift",
            isNew: true, critique: ["A symbol alone needs its help text, which VoiceOver reads too."], looks: [.classic],
            sections: [CatalogSection("Buttons", [
                CatalogVariant("Symbol", props: "name, help, action") { ChatIcon("square.and.pencil", "New Chat") {} },
                CatalogVariant("Action", props: "title, symbol") { ChatActionLabel(title: "Ask Again", symbol: "arrow.clockwise") },
                CatalogVariant("Tool style", props: ".buttonStyle(ChatToolButtonStyle())") {
                    Button("Sources") {}.buttonStyle(ChatToolButtonStyle())
                },
            ])])
    }

    fileprivate static var catalogColors: AssistantLook.Colors {
        var colors = AssistantLook.Colors()
        colors.accent = KitHue.care.ink
        return colors
    }

    fileprivate static let assistantAnswer = UUID()

    fileprivate static var assistantSources: [ChatSource] {
        let titles = ["Boat ticket", "Harbour hours", "Lamp offer", "Trip notes"]
        return titles.enumerated().map { index, title in
            ChatSource(number: index + 1,
                       item: SourceItem(ref: SourceRef(SourceKind("page"), "\(index)"), time: Date(timeIntervalSince1970: 1_800_000_000),
                                        title: title, place: "Pages"),
                       isCited: index < 2)
        }
    }
}

/// The draft fields need a focus, which only a view can hold.
private struct CatalogDraft: View {
    let draft: Draft
    @FocusState private var focus: ChatDraftField?

    var body: some View {
        ChatDraftFields(draft: draft, edit: { _ in }, focus: $focus).frame(width: 420)
    }
}

@MainActor
extension KitCatalog {
    static var chatStarters: CatalogEntry {
        CatalogEntry(id: "chat-starters", group: "Assistant", name: "Ready questions",
            summary: "The empty chat: what it is for, and questions to start with. A low window drops the symbol first.",
            source: "GenesisKitAIAssistantComponents/ChatStarters.swift", isNew: true,
            critique: ["The app gives the questions, the title and the promise."], looks: [.classic],
            sections: [CatalogSection("Empty chat", flow: .column, [
                CatalogVariant("Plain", props: "starters, ask") {
                    ChatStarters(starters: [ReadyQuestion(text: "When is high tide?"), ReadyQuestion(text: "Where are the tickets?")]) { _ in }
                        .frame(width: 520, height: 320)
                },
                CatalogVariant("With symbols and words of the app", props: "ReadyQuestion(symbol:), assistantWords") {
                    ChatStarters(starters: [ReadyQuestion(symbol: "sailboat", text: "When is high tide?"),
                                            ReadyQuestion(symbol: "ticket", text: "Where are the tickets?")]) { _ in }
                        .environment(\.assistantWords, catalogWords)
                        .frame(width: 520, height: 320)
                },
            ])])
    }

    static var chatNext: CatalogEntry {
        let next = [ReadyQuestion(text: "When is the next boat?"), ReadyQuestion(text: "What does the lamp cost?")]
        return CatalogEntry(id: "chat-next", group: "Assistant", name: "Next questions",
            summary: "Questions under the last answer. A press puts one into the field.",
            source: "GenesisKitAIAssistantComponents/ChatNext.swift", isNew: true,
            critique: ["The Tab hint shows only when the app takes the key."], looks: [.classic],
            sections: [CatalogSection("List", flow: .column, [
                CatalogVariant("Plain", props: "questions, take") { ChatNextList(questions: next) { _ in }.frame(width: 420) },
                CatalogVariant("With the Tab key", props: "showsTabKey: true") {
                    ChatNextList(questions: next, showsTabKey: true) { _ in }.frame(width: 420)
                },
            ])])
    }

    static var chatCards: CatalogEntry {
        CatalogEntry(id: "chat-cards", group: "Assistant", name: "Habit and note lines",
            summary: "The offer to run a question every day, and the offer to remember a sentence.",
            source: "GenesisKitAIAssistantComponents/ChatHabitLine.swift · GenesisKitAIAssistantComponents/ProposalLine.swift",
            isNew: true, critique: ["Both are quiet lines, so they do not compete with the answer."], looks: [.classic],
            sections: [CatalogSection("Lines", flow: .column, [
                CatalogVariant("A habit, plain", props: "days, minutes") { ChatHabitLine(days: 4, minutes: 540).frame(width: 520) },
                CatalogVariant("A habit in a look of the app", props: ".environment(\\.assistantLook, …)") {
                    ChatHabitLine(days: 4, minutes: 540).frame(width: 520)
                        .environment(\.assistantLook, AssistantLook(colors: catalogColors))
                },
                CatalogVariant("A note, plain", props: "text") { ProposalLine(text: "Lamps come from Harbour Street.").frame(width: 520) },
                CatalogVariant("A changed note", props: "text, old") {
                    ProposalLine(text: "Lamps come from Quay Street.", old: "Lamps come from Harbour Street.").frame(width: 520)
                },
            ])])
    }

    static var chatSteps: CatalogEntry {
        let steps = [
            ChatStep(id: "0", kind: .lookup("search"), title: "Searched for the boat ticket", found: [1, 2],
                     result: "Two pages name a boat.", state: .done, began: Date(timeIntervalSince1970: 1_800_000_000), seconds: 0.4),
            ChatStep(id: "1", kind: .check, title: "Checked the sentences", state: .done,
                     began: Date(timeIntervalSince1970: 1_800_000_001), seconds: 1.2),
        ]
        return CatalogEntry(id: "chat-steps", group: "Assistant", name: "Steps of an answer",
            summary: "What was done for an answer, on a joined rail, with what each step found.",
            source: "GenesisKitAIAssistantComponents/ChatStepsView.swift", isNew: true,
            critique: ["A failed step stays open with its reason."], looks: [.classic],
            sections: [CatalogSection("Rail", flow: .column, [
                CatalogVariant("Plain", props: "answer, steps, sources") {
                    ChatStepsView(answer: assistantAnswer, steps: steps, sources: assistantSources).frame(width: 520)
                },
                CatalogVariant("With a plug-in screen", props: "screens:") {
                    ChatStepsView(answer: assistantAnswer, steps: steps, sources: assistantSources,
                                  screens: PluginScreens([CatalogPageScreen()])).frame(width: 520)
                },
            ])])
    }

    static var chatDrafts: CatalogEntry {
        CatalogEntry(id: "chat-drafts", group: "Assistant", name: "Draft fields",
            summary: "The fields of a mail, event or reminder draft on its card.",
            source: "GenesisKitAIAssistantComponents/ChatDraftFields.swift · GenesisKitAIAssistantComponents/AssistantFields.swift",
            isNew: true, critique: ["The focus is the caller's, so Escape does not drop a draft while typed."], looks: [.classic],
            sections: [CatalogSection("Fields", flow: .column, [
                CatalogVariant("Plain", props: "draft, edit, focus") {
                    CatalogDraft(draft: Draft(kind: .reminder, subject: "Buy the boat ticket"))
                },
                CatalogVariant("With notes of the app", props: "Draft(notes:)") {
                    CatalogDraft(draft: Draft(kind: .mail, to: "harbour@example.com", subject: "Lamp offer",
                                              body: "Please send the offer.", notes: ["The address comes from an invented page."]))
                },
            ])])
    }

    static var chatPickers: CatalogEntry {
        let choices = ["Tide", "Quay"].map { name in
            ChatChoice(id: .init(provider: "harbour", model: name), name: "Harbour: \(name)",
                       destination: ChatDestination(place: .internet("Harbour"), model: name), provider: "Harbour", model: name)
        }
        return CatalogEntry(id: "chat-pickers", group: "Assistant", name: "Model and effort pickers",
            summary: "Every model with its search and where the text goes, the levels of thinking, and asking once more.",
            source: "GenesisKitAIAssistantComponents/ChatModelPicker.swift · GenesisKitAIAssistantComponents/ChatEffortPicker.swift"
                + " · GenesisKitAIAssistantComponents/ChatAskWith.swift",
            isNew: true, critique: ["The marked row follows only models that can be picked."], looks: [.classic],
            sections: [CatalogSection("Pickers", [
                CatalogVariant("Models, plain", props: "choices, chosen") {
                    ChatModelPicker(choices: choices, chosen: choices[0].id, choose: { _ in }, setUp: {})
                },
                CatalogVariant("Effort", props: "levels, standard, current") {
                    ChatEffortPicker(levels: ["low", "medium", "high"], standard: "medium", current: "high") { _ in }
                },
                CatalogVariant("Ask again with", props: "askWith") {
                    ChatAskWithList(choices: choices, chosen: choices[1].id, choose: { _ in }, setUp: {})
                },
            ])])
    }

    static var chatFooter: CatalogEntry {
        CatalogEntry(id: "chat-footer", group: "Assistant", name: "Under an answer",
            summary: "The line about the turn, its actions, and the row that says a turn stopped.",
            source: "GenesisKitAIAssistantComponents/ChatTurnFooter.swift", isNew: true,
            critique: ["Rare actions stay in More."], looks: [.classic],
            sections: [CatalogSection("Footer", flow: .column, [
                CatalogVariant("Plain", props: "text") { ChatTurnFooter(text: "The boat leaves at nine.").frame(width: 520) },
                CatalogVariant("With what an app adds", props: "line, askAgain, save, leftOut") {
                    ChatTurnFooter(line: "Tide · 2.1 s", text: "The boat leaves at nine.", askAgain: {},
                                   leftOut: ["Logbook"], save: {}).frame(width: 520)
                },
                CatalogVariant("Failed", props: "ChatStateRow(symbol:, text:, retry:)") {
                    ChatStateRow(symbol: "exclamationmark.triangle", text: "The model did not answer.", retry: {}).frame(width: 520)
                },
            ])])
    }

    static var chatSlash: CatalogEntry {
        let ready = [ChatShortcut(name: "tide", question: "When is high tide?")]
        let skill = ChatSkillRow(skill: ChatSkill(id: "log", name: "Logbook", words: "Writes a line of the logbook.",
                                                  place: "~/skills", characters: 400))
        return CatalogEntry(id: "chat-slash", group: "Assistant", name: "Slash list and shortcuts",
            summary: "What / opens in the field, and the sheet that renames and deletes saved questions.",
            source: "GenesisKitAIAssistantComponents/ChatSlashList.swift", isNew: true,
            critique: ["The list stays inside the composer, so the field keeps the keys."], looks: [.classic],
            sections: [CatalogSection("List", flow: .column, [
                CatalogVariant("Plain", props: "items, selected") {
                    ChatSlashList(items: ready.map(ChatSlashItem.ask) + [.edit], selected: 0) { _ in }.frame(width: 420)
                },
                CatalogVariant("With a skill of the app", props: ".skill(ChatSkillRow)") {
                    ChatSlashList(items: ready.map(ChatSlashItem.ask) + [.edit, .skill(skill)], selected: 2) { _ in }
                        .frame(width: 420)
                },
                CatalogVariant("Sheet", props: "shortcuts, done") { ChatShortcutsSheet(shortcuts: ready) { _ in } },
            ])])
    }

    static var chatList: CatalogEntry {
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let chats = ["Boat ticket", "Lamp offer"].map { title in
            ChatSummary(id: ChatID(), title: title, created: date, updated: date, messages: 2)
        }
        return CatalogEntry(id: "chat-list", group: "Assistant", name: "List of chats",
            summary: "Chats under headings by age, with search. Without extras it is a plain list.",
            source: "GenesisKitAIAssistantComponents/ChatListView.swift · GenesisKitAIAssistantComponents/ChatRowButtonStyle.swift",
            isNew: true, critique: ["The row keeps room for its menu, so a title does not wrap again."], looks: [.classic],
            sections: [CatalogSection("Lists", [
                CatalogVariant("Plain", props: "chats, open, search, select") {
                    ChatListView(chats: chats, open: chats[0].id, search: .constant(""), select: { _ in })
                        .environment(\.assistantNow, date)
                        .frame(width: 260, height: 300)
                },
                CatalogVariant("With what an app adds", props: "newChat, notice, footMenu") {
                    ChatListView(chats: chats, open: chats[1].id, allows: [.rename, .delete], search: .constant(""),
                                 select: { _ in }, newChat: {},
                                 notice: ChatListEntry(title: "Kept on this Mac", symbol: "desktopcomputer"),
                                 footMenu: [ChatListEntry(title: "Delete All Chats…", isDestructive: true)])
                        .environment(\.assistantNow, date)
                        .frame(width: 260, height: 300)
                },
            ])])
    }

    static var chatOrders: CatalogEntry {
        let page = URL(string: "https://example.com/harbour/tickets")!
        let open = ChatOrder(command: "page.open", targets: [
            CommandTarget(number: 1, title: "Boat tickets", detail: page.absoluteString, action: .openPage(page, browser: nil)),
        ])
        let flagged = ChatOrder(command: "page.open", targets: [
            CommandTarget(title: "Sign in", detail: "https://example.com/in?key=abc", action: .openPage(page, browser: nil),
                          warning: "This address signs you in."),
        ])
        let own = ChatOrder(command: "lantern.light", targets: [
            CommandTarget(title: "Harbour lantern", detail: "lantern light --at dusk", action: .own("dusk")),
        ], title: "Light the lantern")
        return CatalogEntry(id: "chat-order", group: "Assistant", name: "Command card",
            summary: "What a command would act on, shown whole before a press: pages, files, drafts and actions of an app.",
            source: "GenesisKitAIAssistantComponents/ChatOrderCard.swift", isNew: true,
            critique: ["An address is never cut, so a long one makes a tall card.", "A flagged target offers no standing permission."],
            looks: [.classic],
            sections: [CatalogSection("Cards", flow: .column, [
                CatalogVariant("Plain", props: "order, about") {
                    ChatOrderCard(order: open, about: nil).frame(width: 520)
                },
                CatalogVariant("A warning", props: "target.warning") {
                    ChatOrderCard(order: flagged, about: catalogCommands.command("page.open")?.about, catalog: catalogCommands)
                        .frame(width: 520)
                },
                CatalogVariant("With what an app adds", props: "screens: words and picture, title") {
                    ChatOrderCard(order: own, about: catalogCommands.command("lantern.light")?.about,
                                  screens: PluginScreens([CatalogPageScreen()]), catalog: catalogCommands)
                        .frame(width: 520)
                },
            ])])
    }

    static var chatHandover: CatalogEntry {
        let morning = Date(timeIntervalSince1970: 1_790_000_000)
        func row(_ title: String, _ text: String, _ place: String,
                 _ state: CommandTarget.State = .offered) -> CommandTarget {
            var target = CommandTarget(place: place, title: title, detail: text, action: .own(title),
                                       warning: "Harbour meetings: asks each time.", state: state)
            target.seen = morning
            return target
        }
        func card(_ targets: [CommandTarget], to receiver: String, notes: [String]) -> ChatOrder {
            var order = ChatOrder(command: HandoverCard.command, app: receiver, targets: targets, title: "Send to \(receiver)?")
            order.notes = notes
            return order
        }
        let berth = row("Berth fees", "Priya wants the fees for the winter berth paid before March.",
                        "Harbour meetings · who: Priya")
        let tide = row("Tide table", "Oren reads the spring tides from the new table from Monday.",
                       "Harbour meetings · who: Oren")
        let letter = row("A letter of the yard", "The yard can take the boat out on the second Friday.",
                         "Mail · from: yard@example.com")
        let long = row("The whole of the crane talk", String(repeating: "The crane is booked and the straps are checked. ", count: 12),
                       "Harbour meetings · who: Priya")
        let claude = "Claude · large"
        let sent = CommandTarget.State.done(morning, .once, undo: HandoverCard.takeBack)
        let relay = card([
            CommandTarget(title: "When is the crane?", detail: "When is the crane?\nOn the second Friday.", action: HandoverCard.turn),
            CommandTarget(title: "What does the berth cost?", detail: "What does the berth cost?\nThe yard did not say yet.",
                          action: HandoverCard.turn),
        ], to: "An agent", notes: ["You asked.", "Account work, folder harbour, asks before each write."])
        func drawn(_ order: ChatOrder) -> some View { ChatOrderCard(order: order, about: nil).frame(width: 520) }
        return CatalogEntry(id: "chat-handover", group: "Assistant", name: "Ask before a handover",
            summary: "What would go to a model or an agent, shown whole: a row for each piece, and only a press sends it.",
            source: "GenesisKitAIAssistantComponents/ChatOrderCard.swift · GenesisKitAIAssistantComponents/ChatLeavingRow.swift", isNew: true,
            critique: ["Every text stands open, so a long piece makes a tall card.", "No key presses it."],
            looks: [.classic],
            sections: [CatalogSection("Cards", flow: .column, [
                CatalogVariant("One piece", props: "order.command = HandoverCard.command") {
                    drawn(card([berth], to: claude, notes: ["You asked."]))
                },
                CatalogVariant("Three pieces from two places", props: "three targets, notes") {
                    drawn(card([berth, tide, letter], to: claude, notes: ["The model asks for this.", "Harbour meetings: asks each time.", "2 results that need no question go along too, from Notes."]))
                },
                CatalogVariant("A long text", props: "nothing is folded") { drawn(card([long], to: claude, notes: ["You asked."])) },
                CatalogVariant("A part of a chat to an agent", props: "HandoverCard.turn, order.ticked") {
                    var order = relay
                    order.ticked = [1]
                    return drawn(order)
                },
                CatalogVariant("After Leave These Out", props: "state: refused") {
                    drawn(card([row("Berth fees", berth.detail, "Harbour meetings", .refused)], to: claude, notes: []))
                },
                CatalogVariant("Sent, then Take Back", props: "state: done, then undone") {
                    VStack(spacing: 12) {
                        drawn(card([row("Berth fees", berth.detail, "Harbour meetings", sent)], to: claude, notes: []))
                        drawn(card([row("Tide table", tide.detail, "Harbour meetings", .undone)], to: claude, notes: []))
                    }
                },
            ]), CatalogSection("Settings row", flow: .column, [
                CatalogVariant("The three states", props: "title, choice") {
                    VStack(spacing: 8) {
                        ChatLeavingRow(title: "Harbour meetings", choice: .constant(.ask))
                        ChatLeavingRow(title: "Notes", choice: .constant(.always))
                        ChatLeavingRow(title: "Letters", choice: .constant(.never))
                    }
                    .frame(width: 520)
                },
            ])])
    }

    static var chatCommands: CatalogEntry {
        CatalogEntry(id: "chat-commands", group: "Assistant", name: "Command permissions",
            summary: "Every command of a chat with its level, and a button per group that allows all of it.",
            source: "GenesisKitAIAssistantComponents/ChatCommandPicker.swift", isNew: true,
            critique: ["A command that always asks first offers no level to run without a card."], looks: [.classic],
            sections: [CatalogSection("Lists", flow: .column, [
                CatalogVariant("Plain", props: "model") {
                    ChatCommandList(model: CommandRulesModel(CommandRules(), catalog: catalogCommands)).frame(width: 400)
                },
                CatalogVariant("With what an app adds", props: "catalog, inChat") {
                    ChatCommandPicker(model: CommandRulesModel(CommandRules(), catalog: catalogCommands),
                                      inChat: ["lantern.light"])
                },
            ])])
    }

    static var chatProposal: CatalogEntry {
        CatalogEntry(id: "chat-proposal", group: "Assistant", name: "Note card",
            summary: "What the assistant would remember, shown for a change before it is kept.",
            source: "GenesisKitAIAssistantComponents/ChatProposalCard.swift", isNew: true,
            critique: ["The words can be changed, so the person keeps what they mean."], looks: [.classic],
            sections: [CatalogSection("Cards", flow: .column, [
                CatalogVariant("Plain", props: "draft, answer") {
                    ChatProposalCard(draft: .constant(MemoryDraft(text: "The boat leaves at nine."))).frame(width: 420)
                },
                CatalogVariant("With what an app adds", props: "groups, old") {
                    ChatProposalCard(draft: .constant(MemoryDraft(text: "The boat leaves at ten.")), groups: ["Harbour", "Orchard"],
                                     old: "The boat leaves at nine.").frame(width: 420)
                },
            ])])
    }

    static var chatMessages: CatalogEntry {
        CatalogEntry(id: "chat-messages", group: "Assistant", name: "Question and answer",
            summary: "A question, its answer with steps, sources and footer, and the list that follows it while it grows.",
            source: "GenesisKitAIAssistantComponents/ChatMessages.swift · GenesisKitAIAssistantComponents/ChatMessageView.swift",
            isNew: true, critique: ["A finished answer is not drawn again while another one grows."], looks: [.classic],
            sections: [CatalogSection("Messages", flow: .column, [
                CatalogVariant("Plain", props: "text") {
                    VStack(alignment: .leading, spacing: 12) {
                        ChatQuestionView(text: "Where is the boat ticket?")
                        ChatAnswerView(id: assistantAnswer, text: "It is in the harbour folder [1].", sources: assistantSources)
                    }
                    .frame(width: 520)
                },
                CatalogVariant("With what an app adds", props: "screens, actions, save") {
                    var actions = ChatAnswerView.Actions()
                    actions.askAgain = {}
                    actions.save = {}
                    return ChatAnswerView(id: assistantAnswer, text: "The gate costs 90 [1].", sources: assistantSources,
                                          screens: PluginScreens([CatalogPageScreen()]), actions: actions)
                        .frame(width: 520)
                },
                CatalogVariant("The list", props: "entries, chat, row, live") {
                    ChatMessages(entries: [ChatEntry(message: ChatMessage(role: .person, text: "When does the boat leave?",
                                                                          created: Date(timeIntervalSince1970: 0)))],
                                 chat: ChatID(UUID())) { entry, _, _ in
                        ChatQuestionView(text: entry.message.text)
                    } live: { _, _ in
                        EmptyView()
                    }
                    .frame(width: 520, height: 160)
                },
            ])])
    }

    static var chatComposer: CatalogEntry {
        var values = ChatComposer.Values()
        values.chips = [ChatChip(.file(AttachedFile(name: "tides.txt", text: "High tide at noon")), label: "tides.txt",
                                 symbol: "doc")]
        values.destination = ChatDestination(place: .internet("Harbour"), model: "lamp-1")
        var actions = ChatComposer.Actions()
        actions.addFiles = { _ in }
        actions.openAnswers = {}
        return CatalogEntry(id: "chat-composer", group: "Assistant", name: "Composer",
            summary: "The field with what is attached, the model and the send button. Alone it is a field and a send button.",
            source: "GenesisKitAIAssistantComponents/ChatComposer.swift", isNew: true,
            critique: ["A button shows only when the app gives its value, so a bare field stays calm."], looks: [.classic],
            sections: [CatalogSection("Fields", flow: .column, [
                CatalogVariant("Plain", props: "draft") { CatalogComposer().frame(width: 520) },
                CatalogVariant("With what an app adds", props: "values: chips, destination · actions: addFiles, openAnswers") {
                    CatalogComposer(values: values, actions: actions).frame(width: 520)
                },
            ])])
    }

    static var chatWaiting: CatalogEntry {
        let plain = [ChatWaiting(question: "Where is the boat ticket?")]
        let rich = plain + [ChatWaiting(question: "Write the logbook line", chips: [
            ChatChip(.file(AttachedFile(name: "tides.txt", text: "High tide at noon")), label: "tides.txt", symbol: "doc"),
        ], skill: ChatSkill(id: "log", name: "Logbook", words: "Writes a line of the logbook.", place: "~/skills", characters: 400))]
        return CatalogEntry(id: "chat-waiting", group: "Assistant", name: "Waiting questions",
            summary: "The questions that wait while an answer is written, above the field.",
            source: "GenesisKitAIAssistantComponents/ChatQueue.swift", isNew: true,
            critique: ["In a narrow field the two words become symbols."], looks: [.classic],
            sections: [CatalogSection("Lists", flow: .column, [
                CatalogVariant("Plain", props: "items, sendNow, takeBack") {
                    ChatWaitingList(items: plain, sendNow: { _ in }, takeBack: { _ in }).frame(width: 520)
                },
                CatalogVariant("With a skill and a file of an app", props: "ChatWaiting: chips, skill") {
                    ChatWaitingList(items: rich, sendNow: { _ in }, takeBack: { _ in }).frame(width: 520)
                },
            ])])
    }

    static var chatDeleted: CatalogEntry {
        CatalogEntry(id: "chat-deleted", group: "Assistant", name: "Deleted line",
            summary: "The line of a thing that was just deleted, with a way back.",
            source: "GenesisKitAIAssistantComponents/ChatUndo.swift", isNew: true,
            critique: ["A long title is cut in its middle."], looks: [.classic],
            sections: [CatalogSection("Line", flow: .column, [
                CatalogVariant("Plain", props: "title, undo") { ChatDeletedLine(title: "Boat ticket") {}.frame(width: 420) },
                CatalogVariant("In a look of the app", props: "ChatDeleted · .environment(\\.assistantLook, …)") {
                    ChatDeletedLine(ChatDeleted(chat: ChatID(), title: "Lamp offer", wasOpen: true)) {}
                        .environment(\.assistantLook, AssistantLook(colors: catalogColors)).frame(width: 420)
                },
            ])])
    }

    static var chatFind: CatalogEntry {
        CatalogEntry(id: "chat-find", group: "Assistant", name: "Find line",
            summary: "Finds words in the open chat and steps between the finds.",
            source: "GenesisKitAIAssistantComponents/ChatFind.swift", isNew: true,
            critique: ["Return goes on, Shift-Return goes back and Escape closes."], looks: [.classic],
            sections: [CatalogSection("Line", flow: .column, [
                CatalogVariant("Plain", props: "words, position") {
                    ChatFindBar(words: .constant(""), position: "").frame(width: 420)
                },
                CatalogVariant("With what an app adds", props: "hasHits, move, close") {
                    ChatFindBar(words: .constant("boat"), position: "2 of 5", hasHits: true).frame(width: 420)
                },
            ])])
    }

    private static var catalogCommands: CommandCatalog {
        CommandCatalog([
            (PluginID("catalog"), CatalogCommand(about: CommandAbout(
                id: "page.open", preset: "harbour", title: "Open a page", words: "Opens the page of a source.",
                model: "Opens a page.", symbol: "globe"))),
            (PluginID("catalog"), CatalogCommand(about: CommandAbout(
                id: "lantern.light", preset: "harbour", title: "Light a lantern", words: "Lights an invented lantern.",
                model: "Lights a lantern.", symbol: "lightbulb", ceiling: .ask))),
        ], presets: [CommandPreset(id: "harbour", title: "Harbour", words: "Everything at the harbour.", symbol: "sailboat")])
    }

    private static var catalogWords: AssistantWords {
        var words = AssistantWords.standard
        words.emptyTitle = "Ask the harbour"
        words.emptyWords = "Every answer shows its page."
        return words
    }
}

/// An invented plug-in, so the sheet shows what an app can add to a card.
private struct CatalogPageScreen: PluginScreen {
    let plugin = PluginID("catalog")
    let kinds: Set<SourceKind> = [SourceKind("page")]

    func picture(of source: ChatSource, isLarge: Bool) -> AnyView? {
        AnyView(LinearGradient(colors: [.blue, .teal], startPoint: .topLeading, endPoint: .bottomTrailing))
    }

    func badge(of source: ChatSource) -> AnyView? {
        AnyView(Image(systemName: "checkmark.seal.fill").font(.system(size: 10)).foregroundStyle(KitHue.care.ink))
    }

    func words(for action: CommandAction) -> ChatOrderWords.Own? {
        guard case .own = action else { return nil }
        return ChatOrderWords.Own(symbol: "lightbulb", verb: "Light", again: "Light Again", past: "Lit", title: "Light the lantern")
    }

    func picture(of target: CommandTarget) -> AnyView? {
        guard case .own = target.action else { return nil }
        return AnyView(LinearGradient(colors: [.orange, .yellow], startPoint: .top, endPoint: .bottom))
    }
}

/// An invented command: it only says what it is.
private struct CatalogCommand: ChatCommand {
    let about: CommandAbout

    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
}

/// The messages of the open chat, with the answer that grows and the field.
private struct CatalogThread: View {
    @ObservedObject var session: AssistantChat
    @ObservedObject var live: LiveAnswer

    var body: some View {
        VStack(spacing: 0) {
            ChatMessages(entries: session.entries, chat: session.id, isBusy: session.isBusy) { entry, _, _ in
                if entry.message.role == .person {
                    ChatQuestionView(text: entry.message.text)
                } else {
                    ChatAnswerView(id: entry.id, text: entry.message.text, sources: entry.sources)
                }
            } live: { _, _ in
                if let reply = live.reply {
                    ChatQuestionView(text: reply.question)
                    ChatAnswerView(id: reply.id, text: reply.text, sources: reply.sources, activity: reply.activity,
                                   state: reply.state)
                }
            }
            ChatComposer(draft: $session.draft, values: values, actions: actions)
        }
    }

    private var values: ChatComposer.Values {
        var values = ChatComposer.Values()
        values.isBusy = session.isBusy
        values.blocker = session.blocker
        return values
    }

    private var actions: ChatComposer.Actions {
        var actions = ChatComposer.Actions()
        actions.send = { session.send() }
        actions.stop = { session.stop() }
        return actions
    }
}

/// A whole small chat over an invented app and the script that stands for an engine.
private struct CatalogSmallChat: View {
    /// What is asked when the drawing appears, each in a chat of its own.
    let questions: [String]
    /// How long the script waits between two pieces of its answer.
    var step: Duration = .zero
    @StateObject private var holder = Holder()

    @MainActor
    private final class Holder: ObservableObject {
        private var made: AssistantDesk?

        func desk(step: Duration, sources: [ChatSource]) -> AssistantDesk {
            if let made { return made }
            let store = ChatMemory()
            let desk = AssistantDesk(.inventedApp(talker: ScriptedChat(store: store, step: step) { sources }, store: store))
            made = desk
            return desk
        }
    }

    var body: some View {
        CatalogDeskView(desk: holder.desk(step: step, sources: KitCatalog.assistantSources), questions: questions)
    }
}

private struct CatalogDeskView: View {
    @ObservedObject var desk: AssistantDesk
    let questions: [String]

    var body: some View {
        HStack(spacing: 0) {
            ChatListView(chats: desk.chats, open: desk.open.id, search: .constant(""), select: { _ in })
                .frame(width: 180)
            CatalogThread(session: desk.open, live: desk.open.live)
        }
        .frame(width: 640, height: 420)
        .task {
            guard desk.open.entries.isEmpty, !desk.open.isBusy else { return }
            for (place, question) in questions.enumerated() {
                if place > 0 {
                    await desk.settled()
                    desk.newChat()
                }
                desk.open.draft = question
                desk.open.send()
            }
            await desk.reloadList()
        }
    }
}

extension KitCatalog {
    static var chatWindows: CatalogEntry {
        CatalogEntry(id: "chat-windows", group: "Assistant", name: "Window and small bar",
            summary: "What the floating window and the small bar of an app hold, over a script that stands for an engine.",
            source: "GenesisKitAIAssistant/ChatPanelController.swift", isNew: true,
            critique: ["The panels themselves are not drawn. The catalog shows what they hold."], looks: [.classic],
            sections: [CatalogSection("States", flow: .column, [
                CatalogVariant("Window with its list", props: "one question") {
                    CatalogAssistantWindows(question: "Where is the boat ticket?", isBar: false)
                },
                CatalogVariant("Small bar, empty", props: "no question") { CatalogAssistantWindows(isBar: true) },
                CatalogVariant("Small bar, an answer with a card", props: "a question that offers") {
                    CatalogAssistantWindows(question: "Write a draft to Alice", isBar: true)
                },
            ])])
    }

    static var chatSmall: CatalogEntry {
        CatalogEntry(id: "chat-small", group: "Assistant", name: "Small chat",
            summary: "The session with its list, its messages and its field, over a script that stands for an engine.",
            source: "GenesisKitAIAssistant/AssistantDesk.swift", isNew: true,
            critique: ["It draws the blocks side by side. The whole window of an app is not in the kit yet."], looks: [.classic],
            sections: [CatalogSection("States", flow: .column, [
                CatalogVariant("Empty", props: "no question") { CatalogSmallChat(questions: []) },
                CatalogVariant("A growing answer", props: "slow step") {
                    CatalogSmallChat(questions: ["Where is the boat ticket?"], step: .seconds(2))
                },
                CatalogVariant("Two chats", props: "two questions") {
                    CatalogSmallChat(questions: ["Where is the boat ticket?", "What did the lamp cost?"])
                },
            ])])
    }
}

/// The window and the small bar of an invented app, without their panels.
private struct CatalogAssistantWindows: View {
    var question: String?
    let isBar: Bool
    @StateObject private var holder = Holder()

    @MainActor
    private final class Holder: ObservableObject {
        private var made: (desk: AssistantDesk, bar: BarModel)?

        func parts(_ sources: [ChatSource]) -> (desk: AssistantDesk, bar: BarModel) {
            if let made { return made }
            let store = ChatMemory()
            let talker = ScriptedChat(store: store, step: .zero) { sources }
            let desk = AssistantDesk(.inventedApp(talker: talker, store: store))
            let parts = (desk, BarModel(desk: desk, findFront: { nil }, readWindow: { _ in nil }))
            made = parts
            return parts
        }
    }

    var body: some View {
        let parts = holder.parts(KitCatalog.assistantSources)
        Group {
            if isBar {
                BarView(model: parts.bar, desk: parts.desk, tallest: 360).frame(width: 680, height: 420)
            } else {
                ChatWindowView(desk: parts.desk).frame(width: 760, height: 520)
            }
        }
        .task {
            guard let question, parts.desk.open.entries.isEmpty, !parts.desk.open.isBusy else { return }
            parts.desk.open.draft = question
            parts.desk.open.send()
        }
    }
}
