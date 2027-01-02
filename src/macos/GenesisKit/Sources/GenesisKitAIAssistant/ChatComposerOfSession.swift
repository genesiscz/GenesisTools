// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatComposerOfSession.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatComposerOfSession.swift
//
//  The field, filled from the open chat, with the rows of this app in its menu "+".
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

struct ChatComposerOfSession: View {
    @ObservedObject var session: AssistantChat
    /// Its own object, so that a search does not draw the messages again.
    @ObservedObject var finder: ChatFinder
    let openAnswers: () -> Void
    /// Only the side column and the small bar have one.
    var close: (() -> Void)?
    /// Only the small bar has one: Command-Return takes the chat to its window.
    var inWindow: (() -> Void)?

    init(session: AssistantChat, openAnswers: @escaping () -> Void, close: (() -> Void)? = nil,
         inWindow: (() -> Void)? = nil) {
        self.session = session
        finder = session.finder
        self.openAnswers = openAnswers
        self.close = close
        self.inWindow = inWindow
        _shortcutData = AppStorage(wrappedValue: Data(), session.desk.setup.keys.shortcuts)
    }

    @State private var showsDay = false
    @AppStorage private var shortcutData: Data
    @Environment(\.assistantWords) private var words

    var body: some View {
        ChatComposer(draft: $session.draft, values: values, rules: session.commandRules, dictation: dictation,
                     showsAttachPanel: $showsDay, actions: actions)
    }

    var dictation: ChatDictation? { session.desk.setup.hasDictation ? session.dictation : nil }

    private var values: ChatComposer.Values {
        var values = ChatComposer.Values()
        values.chips = session.chips
        values.skill = session.skill
        values.skills = session.skills
        values.shortcuts = ChatShortcuts.read(shortcutData)
        values.ready = session.desk.setup.readyShortcuts
        values.things = session.mentions + finder.found
        values.waiting = session.waiting
        values.isBusy = session.isBusy
        values.blocker = session.blocker
        values.pick = session.pick
        values.choices = session.choices
        values.destination = session.destination
        values.allowances = session.allowances
        values.readingFiles = session.readingFiles
        values.attachNote = session.attachNote
        values.hasFiles = !session.fileChips.isEmpty
        values.hasNext = !session.nextQuestions.isEmpty
        values.hasOfferedCard = session.newestOffered != nil
        values.focusRequest = session.focusRequest
        values.commandsRequest = session.commandsRequest
        return values
    }

    var actions: ChatComposer.Actions {
        var actions = ChatComposer.Actions()
        actions.send = { session.send() }
        actions.stop = { session.stop() }
        actions.commandReturn = { session.commandReturn() }
        actions.escape = { session.escape() }
        actions.recall = { session.recallQuestion() }
        actions.takeNext = { if let first = session.nextQuestions.first { session.take(first) } }
        actions.take = { session.take($0) }
        actions.takeSkill = { session.take($0) }
        actions.removeSkill = { session.removeSkill() }
        actions.remove = { session.remove($0) }
        actions.choose = { id in Task { await session.choose(id) } }
        actions.chooseEffort = { level in Task { await session.choose(effort: level) } }
        actions.menuOpened = { Task { await session.modelMenuOpened() } }
        actions.loadSkills = { Task { await session.loadSkills() } }
        actions.loadThings = { Task { await session.loadMentions() } }
        actions.typedThing = { session.finder.type($0) }
        actions.sendNow = { session.sendNow($0) }
        actions.backToField = { session.backToField($0) }
        actions.saveShortcuts = { shortcutData = ChatShortcuts.data($0) }
        actions.focus = { session.focus() }
        actions.commandsShown = { await session.lookForTools() }
        actions.disappeared = { session.voice.stop() }
        actions.panel = { session.closePanel = $0 }
        actions.askSeenBefore = { session.askAboutFiles(words.seenBefore) }
        actions.readLastAnswer = { session.readLastAnswer() }
        actions.addFiles = { session.addFiles($0) }
        actions.addPicture = { session.addPicture($0) }
        actions.attach = session.dateRows(attach, pickDate: { showsDay = true })
        actions.attachPanel = session.datePanel { day in
            attach(day)
            showsDay = false
        }
        actions.framePart = session.framePart
        actions.openAnswers = session.desk.setup.hasAnswersPage ? openAnswers : nil
        actions.close = close
        actions.inWindow = inWindow
        return actions
    }

    private func attach(_ day: Date) {
        let chip = session.desk.setup.dateChip(day)
        session.attach(chip.attachment, label: chip.label)
        session.focus()
    }
}
