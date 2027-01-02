// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Settings.swift at 2027-01-02T01:08:48+01:00 at commit hash b7fa52946deb98d340147d0b23c31e83871e1d0d
import Foundation

/// The names under which one assistant saves its settings. The app gives them, so two assistants in one app share
/// nothing, and an app that had settings before keeps every one.
public struct AssistantKeys: Sendable, Equatable {
    public var detail, showsList, shortcuts, commands, doNotSave, waitingToBeErased, offered, notNow: String
    /// The model for each purpose, as JSON of `AnswerSettings`.
    public var models: String
    /// Where the window of the chat keeps its size and place.
    public var window: String
    public var proxyKeepsNoCopy: String

    public init(prefix: String, models: String? = nil) {
        window = prefix + "window"
        detail = prefix + "detail"
        showsList = prefix + "showsList"
        shortcuts = prefix + "shortcuts"
        commands = prefix + "commands"
        doNotSave = prefix + "doNotSave"
        waitingToBeErased = prefix + "waitingToBeErased"
        offered = prefix + "habits.offered"
        notNow = prefix + "habits.notNow"
        self.models = models ?? prefix + "models"
        proxyKeepsNoCopy = self.models + ".proxyKeepsNoCopy"
    }
}
