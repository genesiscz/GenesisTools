// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/AssistantSetup.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantSetup.swift
//
//  Everything that the app gives to the chats, in one value. What has no default decides something that only the app
//  knows, and a default would hide that the app forgot it.
//

import CoreGraphics
import Foundation
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

@MainActor
public struct AssistantSetup {
    public let talker: any ChatTalking
    public let store: any ChatStoring
    /// The names under which the assistant keeps its settings. Two apps with the same ones would read each other's.
    public var keys: AssistantKeys
    /// Every command of the app.
    public var catalog: CommandCatalog
    /// The microphone of the field.
    public var dictation: ChatDictation
    /// False: the app has no dictation, and the field shows no microphone.
    public var hasDictation = true
    /// False: the app has no page for models, and the field and its list of models have no button to it.
    public var hasAnswersPage = true
    /// False: the chat does not offer "Hand to Another Model…". With it on, it does when there are two models or more.
    public var offersHandOver = true
    /// Reads the text of an added picture on this Mac.
    public var pictureText: AttachReader.Recognition
    /// Whether a question only asks to remember a thing. It needs no model.
    public var isToRemember: (_ question: String) -> Bool
    /// The boxes of the cards that wait, for one chat.
    public var ticks: (CommandRulesModel) -> ChatTicks
    /// What a card and VoiceOver say of an action that only the app has.
    public var actionWords: (CommandAction) -> ChatOrderWords.Own?
    /// The line that a card holds, when its action runs one, and the action that runs a changed line.
    public var lineText: (CommandAction) -> String?
    public var lineAction: (_ text: String) -> CommandAction?
    /// What the app draws of its sources and commands, for a chat. The closure opens a source.
    public var screens: (AssistantChat, _ openSource: @escaping (ChatSource) -> Void) -> PluginScreens
    /// The rows of "@", from the projects, the applications and the calls.
    public var mentionRows: (_ projects: [String], _ apps: [String], _ calls: [ChatCall]) -> [NamedThing]
    /// The rows of the menu "+" that attach a date, and the panel that picks one.
    public var dateRows: (_ attach: @escaping (Date) -> Void, _ pickDate: @escaping () -> Void) -> [ScreenAction]
    public var datePanel: (_ attach: @escaping (Date) -> Void) -> AnyView
    /// The words about what the app keeps.
    public var words: AssistantWords = .standard
    /// The questions that come next, from the sources of the last answer.
    public var nextQuestions: ([ChatSource]) -> [ReadyQuestion] = { _ in [] }
    /// The switch for written answers.
    public var writesAnswers: () -> Bool = { true }
    /// What VoiceOver says.
    public var announce: (String) -> Void = { _ in }
    /// A read that is quicker than this shows no gaps first: they would only flash.
    public var patience: Duration = .milliseconds(80)
    /// What the person allows. Nil: kept in memory only.
    public var commandRules: CommandRulesModel?
    /// What the app keeps for the person: saved answers and notes. Nil: no answer offers it.
    public var notes: ChatNotes?
    /// There is a thing that one more starter of an empty chat is about. Only the app knows which.
    public var findsStarterSubject: () async -> Bool = { false }
    /// The questions that an empty chat starts with. The argument says whether the subject above is there.
    public var starters: (_ hasSubject: Bool) -> [ReadyQuestion] = { _ in [] }
    /// The ready questions that the list of "/" offers beside the shortcuts of the person.
    public var readyShortcuts: [ChatShortcut] = []
    /// The chip for a date that a person picked. Without a value of the app it holds every read to that day.
    public var dateChip: (Date) -> (attachment: ChatAttachment, label: String) = { day in
        (.narrow(ChatNarrow(time: Calendar.current.dateInterval(of: .day, for: day))),
         day.formatted(.dateTime.weekday(.wide).day().month(.wide)))
    }
    /// How long a deleted chat can be taken back.
    public var undoTime: Duration = .seconds(10)
    public var clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    /// Read Aloud. Nil: the voices of this Mac.
    public var voice: ChatVoice?
    /// What "@" and the search of the whole app offer.
    public var places = ChatPlaces()
    public var findSources = ChatFindSources()
    /// Looks for the tools of this Mac when the list of commands opens. Nil in the tests.
    public var looksForTools: ((CommandRulesModel) async -> Void)?
    /// Lets the person drag a frame on the screen. Nil where there is no screen to frame.
    public var framePart: (() -> Void)?
    /// What would go to a helper model, made for the card, a task, a model and a chat. Nil: the engine asks no helpers.
    public var helperPackage: ((UUID, String?, ChatChoice.ID?, ChatID) async -> HelperPackage?)?
    /// The switch "Propose things to remember".
    public var proposes: () -> Bool = { true }
    /// Opens the setting that makes a source ask before its words leave. Nil: the card names the setting and links nowhere.
    public var openSourceSetting: ((SourceKind) -> Void)?
    /// Makes a routine of a question. Nil while nothing runs routines: an answer then does not offer it.
    public var runEvery: ((String) -> Void)?
    /// Finds the question that keeps coming back. Nil while nothing runs routines.
    public var habits: ChatHabits?

    public init(talker: any ChatTalking, store: any ChatStoring, keys: AssistantKeys, catalog: CommandCatalog,
                dictation: ChatDictation, pictureText: @escaping AttachReader.Recognition,
                isToRemember: @escaping (String) -> Bool, ticks: @escaping (CommandRulesModel) -> ChatTicks,
                actionWords: @escaping (CommandAction) -> ChatOrderWords.Own?,
                lineText: @escaping (CommandAction) -> String?, lineAction: @escaping (String) -> CommandAction?,
                screens: @escaping (AssistantChat, _ openSource: @escaping (ChatSource) -> Void) -> PluginScreens,
                mentionRows: @escaping ([String], [String], [ChatCall]) -> [NamedThing],
                dateRows: @escaping (_ attach: @escaping (Date) -> Void, _ pickDate: @escaping () -> Void) -> [ScreenAction],
                datePanel: @escaping (_ attach: @escaping (Date) -> Void) -> AnyView) {
        self.talker = talker
        self.store = store
        self.keys = keys
        self.catalog = catalog
        self.dictation = dictation
        self.pictureText = pictureText
        self.isToRemember = isToRemember
        self.ticks = ticks
        self.actionWords = actionWords
        self.lineText = lineText
        self.lineAction = lineAction
        self.screens = screens
        self.mentionRows = mentionRows
        self.dateRows = dateRows
        self.datePanel = datePanel
    }
}
