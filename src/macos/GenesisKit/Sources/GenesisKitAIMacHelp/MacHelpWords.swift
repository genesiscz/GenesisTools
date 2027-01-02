import Foundation

/// Every word of the help that a person or a model reads. An app changes what it wants and gives the value to `MacHelp`.
public struct MacHelpWords: Sendable {
    public var name = String(localized: "Mac help")
    public var presetWords = String(localized: "Disk space, ports, sleep and settings.")

    public var diskTitle = String(localized: "Show why the disk is full")
    public var diskWords = String(localized: "The free space and the largest folders. Nothing is changed.")
    public var diskStep = String(localized: "Looked at the disk")
    public var diskSpace: @Sendable (_ free: String, _ total: String) -> String = { String(localized: "The disk has \($0) free of \($1).") }
    public var diskSpaceUnknown = String(localized: "macOS did not say how much space is free.")
    public var diskLargest = String(localized: "The largest folders of your home folder:")
    public var diskHomeUnreadable = String(localized: "I could not read your home folder.")
    public var diskAtLeast: @Sendable (_ size: String) -> String = { String(localized: "at least \($0)") }
    public var diskUnreadable: @Sendable (_ names: String) -> String = { String(localized: "Not readable: \($0).") }
    public var diskPartly: @Sendable (_ names: String) -> String = { String(localized: "Not everything was readable in: \($0).") }
    public var diskAllow = String(localized: "You can allow it in System Settings, Privacy and Security, Full Disk Access.")
    public var diskUnfinished: @Sendable (_ names: String, _ seconds: Int) -> String = {
        String(localized: "Not finished within \(String($1)) s: \($0).")
    }
    public var diskNotCounted = String(localized: "Not counted: the system, applications and other users. Files that share their space are counted in full.")

    public var portTitle = String(localized: "Free a port")
    public var portWords = String(localized: "Who listens on a port, and ending that program. It always asks first.")
    public var portStep = String(localized: "Looked at the port")
    public var portWhich = String(localized: "Which port? For example: free port 3000.")
    public var portNone: @Sendable (_ port: Int) -> String = { String(localized: "There is no port \(String($0)).") }
    public var portNobody: @Sendable (_ port: Int) -> String = { String(localized: "Nobody listens on port \(String($0)).") }
    public var portHidden: @Sendable (_ port: Int) -> String = {
        String(localized: "A program of the system or of another user listens on port \(String($0)). I cannot end it.")
    }
    public var portNotLooked: @Sendable (_ port: Int) -> String = { String(localized: "I could not look at port \(String($0)).") }
    public var portFound: @Sendable (_ port: Int) -> String = { String(localized: "Port \(String($0)):") }
    public var portRefused: @Sendable (_ program: String) -> String = {
        String(localized: "\($0) is a program of the system or of another user, so I do not end it.")
    }
    public var portDetail: @Sendable (_ program: String, _ process: String, _ since: String, _ path: String) -> String = {
        String(localized: "\($0), process \($1), running since \($2)\n\($3)")
    }
    public var portEnd: @Sendable (_ program: String) -> String = { String(localized: "End \($0)") }
    public var portGone = String(localized: "Nothing was done: that program no longer listens there.")
    public var portNotMine = String(localized: "Nothing was done: that program belongs to the system or to another user.")
    public var portNotEnded = String(localized: "macOS did not let me end the program.")

    public var awakeTitle = String(localized: "Keep the Mac awake")
    public var awakeWords = String(localized: "For a time, or until you stop it.")
    public var awakeStep = String(localized: "Offered to keep the Mac awake")
    public var awakeOffer: @Sendable (_ time: String) -> String = { String(localized: "I can keep the Mac awake \($0).") }
    public var awakeAsk = String(localized: "How long shall the Mac stay awake?")
    public var awakeFor: @Sendable (_ time: String) -> String = { String(localized: "for \($0)") }
    public var awakeUntilStopped = String(localized: "until you stop it")
    public var awakeUntilIStop = String(localized: "Until I stop it")
    /// The name under which macOS lists the reason.
    public var awakeReason = String(localized: "The assistant keeps the Mac awake")
    public var awakeFailed = String(localized: "macOS did not let me keep the Mac awake.")

    public var settingTitle = String(localized: "Look up a setting")
    public var settingWords = String(localized: "The page of System Settings for a thing. Nothing is changed.")
    public var settingStep = String(localized: "Looked up a setting")
    public var settingIsIn: @Sendable (_ page: String) -> String = { String(localized: "That is in System Settings, \($0).") }
    public var settingPlace = String(localized: "System Settings")

    public init() {}
}
