//
//  GenesisKitMarkdownConfiguration.swift
//  GenesisKit
//
//  The markdown viewer's tunables in one place: hover previews, tabs, contrast, the toolbar, the file
//  tree, the page extras, and which actions a file or a folder offers. A host sets them at launch; a
//  settings screen can bind to them later. The switches a reader flips in the window are remembered
//  in the defaults, the lists a host chooses are not.
//

import SwiftUI

/// How strongly secondary text stands out from the chrome.
public enum MarkdownContrast: String, CaseIterable, Sendable {
    /// The original greys.
    case standard
    /// Brighter, whiter secondary and muted text. The default.
    case high
}

/// When a toolbar button shows its label beside its icon.
public enum MarkdownToolbarLabels: String, CaseIterable, Sendable {
    case never
    /// Only while the whole row fits at the window's current width.
    case whenRoom
    case always
}

/// Where a dashboard share link opens once it is on the clipboard.
public enum MarkdownShareBrowser: String, CaseIterable, Sendable {
    /// Brave, or the system browser when Brave is not installed. The default.
    case brave
    /// The system's default browser.
    case system
    /// Nowhere: the link is only copied.
    case none

    public var title: String {
        switch self {
        case .brave: return "Brave"
        case .system: return "Default browser"
        case .none: return "Do not open"
        }
    }
}

/// Which files "Go to Location…" (⇧⌘G) lists besides folders.
public enum MarkdownGoToFiles: String, CaseIterable, Sendable {
    /// Markdown, canvas and base files, as the file sidebar's "Show only notes". The default.
    case notes
    /// Every file the viewer opens as a tab: text, JSON, YAML, code.
    case readable
}

/// The folder "Go to Location…" starts in.
public enum MarkdownGoToStart: String, CaseIterable, Sendable {
    /// The open note's folder; the file sidebar's folder when no note is open. The default.
    case noteFolder
    /// The folder the file sidebar shows.
    case sidebarFolder
}

/// How "Go to Location…" opens a file.
public enum MarkdownGoToOpen: String, CaseIterable, Sendable {
    /// A kept tab, or the file's own tab when it is open. The default.
    case tab
    /// The preview tab that the next preview replaces, as a single click in the file sidebar does.
    case previewTab
}

/// What a click on a task box (`- [ ]`) on the page does.
public enum MarkdownTaskClicks: String, CaseIterable, Sendable {
    /// The box changes and the note is written at once. A note with unsaved edits takes it into the draft. The default.
    case saveAtOnce
    /// The box changes the note's draft; ⌘S saves it with the other edits.
    case editDraft
    /// The boxes show the state and do not change.
    case readOnly

    public var title: String {
        switch self {
        case .saveAtOnce: return "Save the note at once"
        case .editDraft: return "Change the draft"
        case .readOnly: return "Nothing (read-only)"
        }
    }

    /// The settings row's one line under its picker.
    public var detail: String {
        switch self {
        case .saveAtOnce: return "The note is saved as soon as a box changes. With unsaved edits, the change goes into the draft."
        case .editDraft: return "The box changes the note's draft. Save the note to keep the change."
        case .readOnly: return "The boxes show which tasks are done and cannot be clicked."
        }
    }
}

/// How a checked task's text looks on the page.
public enum MarkdownTaskDoneStyle: String, CaseIterable, Sendable {
    /// In the secondary text colour. The default.
    case dim
    /// In the secondary text colour and struck through.
    case dimStrike
    /// Like any other item.
    case plain

    public var title: String {
        switch self {
        case .dim: return "Dimmed"
        case .dimStrike: return "Dimmed and struck through"
        case .plain: return "Unchanged"
        }
    }
}

/// The source editor's text size relative to inline code on the page.
public enum MarkdownEditorTextSize: String, CaseIterable, Sendable {
    /// Two points under the page's inline-code size.
    case smaller
    /// The size the page gives code inside its text, so the two panes of split view read alike. The default.
    case page
    /// Two points over the page's inline-code size.
    case larger

    /// Points added to the page's inline-code size at 100%.
    public var offset: Double {
        switch self {
        case .smaller: return -2
        case .page: return 0
        case .larger: return 2
        }
    }
}

/// The space between the source editor's lines.
public enum MarkdownEditorLineSpacing: String, CaseIterable, Sendable {
    /// The font's own line height, as before 2026-11-24.
    case compact
    /// Lines 1.6 times the text size. The default.
    case comfortable
    /// Lines 1.75 times the text size, the page's own spacing.
    case page

    /// The line height as a multiple of the text size (CSS `line-height`); nil is the font's own.
    public var lineHeight: Double? {
        switch self {
        case .compact: return nil
        case .comfortable: return 1.6
        case .page: return 1.75
        }
    }
}

@MainActor
public final class GenesisKitMarkdownConfiguration: ObservableObject {
    public static let shared = GenesisKitMarkdownConfiguration()

    private let defaults: UserDefaults
    private static let prefix = "markdown.config."

    // MARK: Hover previews

    /// A floating, bordered preview of a note after the pointer rests on a link or a tab.
    @Published public var hoverPreview: Bool { didSet { store(hoverPreview, "hoverPreview") } }
    /// How long the pointer rests before the preview opens, in seconds.
    @Published public var hoverPreviewDelay: TimeInterval { didSet { store(hoverPreviewDelay, "hoverPreviewDelay") } }
    /// The floating preview's size, before it is fitted to the screen.
    @Published public var hoverPreviewSize = CGSize(width: 560, height: 440)

    // MARK: Tabs

    /// Tabs wrap onto more rows instead of scrolling sideways.
    @Published public var wrapTabs: Bool { didSet { store(wrapTabs, "wrapTabs") } }
    /// A single click in the file tree opens a preview tab (italic title) that the next single click
    /// replaces. An edit, a double-click or a double-click on the tab keeps it.
    @Published public var previewTabs: Bool { didSet { store(previewTabs, "previewTabs") } }
    /// How tabs fall into groups by themselves (`MarkdownTabGrouping`). `.off` keeps one flat row.
    @Published public var tabGrouping: MarkdownTabGroupRule { didSet { store(tabGrouping.rawValue, "tabGrouping") } }
    /// Groups appear once this many tabs are open; fewer stay one plain row. 0 groups always.
    @Published public var tabGroupFrom: Int { didSet { store(tabGroupFrom, "tabGroupFrom") } }
    /// An automatic group smaller than this joins "Other".
    @Published public var tabGroupMinimum: Int { didSet { store(tabGroupMinimum, "tabGroupMinimum") } }
    /// A Project group with more tabs than this splits by its next folder.
    @Published public var tabGroupSplitAbove: Int { didSet { store(tabGroupSplitAbove, "tabGroupSplitAbove") } }
    /// Wrapped tabs: groups flow one after another (the default), or each open group starts its own rows.
    @Published public var tabGroupRows: Bool { didSet { store(tabGroupRows, "tabGroupRows") } }
    /// Wrapped tabs take at most this many rows and scroll past them, with a fade at the cut edge. 0 is no limit.
    /// Picking a row count drops a dragged height.
    @Published public var wrapTabsMaxRows: Int {
        didSet {
            store(wrapTabsMaxRows, "wrapTabsMaxRows")
            tabBarHeight = 0
        }
    }
    /// The wrapped bar's tallest height in points, dragged on its bottom edge. 0 follows `wrapTabsMaxRows`.
    @Published public var tabBarHeight: Double { didSet { store(tabBarHeight, "tabBarHeight") } }
    /// The reader's in-place edits: group order, collapsed groups, names, tabs moved by hand.
    @Published public var tabGroupState: MarkdownTabGroupState {
        didSet { if let data = try? JSONEncoder().encode(tabGroupState) { store(data, "tabGroupState") } }
    }

    // MARK: Chrome

    @Published public var contrast: MarkdownContrast { didSet { store(contrast.rawValue, "contrast") } }
    @Published public var toolbarLabels: MarkdownToolbarLabels { didSet { store(toolbarLabels.rawValue, "toolbarLabels") } }
    /// The file tree's font grows with the sidebar's width.
    @Published public var treeFontScalesWithWidth: Bool { didSet { store(treeFontScalesWithWidth, "treeFontScalesWithWidth") } }
    /// The file tree's font size at the standard sidebar width, in points.
    @Published public var treeFontSize: Double { didSet { store(treeFontSize, "treeFontSize") } }

    // MARK: Page

    /// A `#` link beside a heading on hover; a click copies the heading's link.
    /// Rendered pages kept after their tab is left, so a switch back shows at once (`MarkdownWebKept`). Each one is
    /// a web process; 0 keeps none.
    @Published public var keptPages: Int { didSet { store(keptPages, "keptPages") } }
    /// The tab that ⌘W shows next is drawn ahead, out of sight, so the close shows it at once (`MarkdownPrewarm`).
    @Published public var prewarmNextTab: Bool { didSet { store(prewarmNextTab, "prewarmNextTab") } }
    @Published public var headingAnchors: Bool { didSet { store(headingAnchors, "headingAnchors") } }
    /// A bar on every code block: its language and a copy button.
    @Published public var codeBlockBar: Bool { didSet { store(codeBlockBar, "codeBlockBar") } }
    /// The heading of the section on screen, pinned to the top of the page.
    @Published public var stickySection: Bool { didSet { store(stickySection, "stickySection") } }
    /// Ticks on the page's scrollbar where the find matches are.
    @Published public var scrollbarMatchMarks: Bool { didSet { store(scrollbarMatchMarks, "scrollbarMatchMarks") } }
    /// What a click on a task box does (Martin, 2026-11-01: "check and it will immediately save the file").
    @Published public var taskClicks: MarkdownTaskClicks { didSet { store(taskClicks.rawValue, "taskClicks") } }
    /// How a checked task's text looks.
    @Published public var taskDoneStyle: MarkdownTaskDoneStyle { didSet { store(taskDoneStyle.rawValue, "taskDoneStyle") } }

    /// Folders a picture may come from besides the vault and the note's own folder (absolute paths, `~/` allowed).
    /// Empty by default: the viewer shows only pictures it can trust to be part of the notes. A picture outside
    /// them says so on the page, with a button to this setting.
    @Published public var pictureFolders: [String] { didSet { store(pictureFolders, "pictureFolders") } }

    // MARK: Editor

    /// The source editor opens the list of notes after `[[` and of tags after `#word` by itself. Off: Esc opens it.
    @Published public var completeWhileTyping: Bool { didSet { store(completeWhileTyping, "completeWhileTyping") } }
    /// The source text's size beside the page's (Martin, 2026-11-24: "the text should be at similar size as the right
    /// panel"). The window's A / 100% / A sizes both panes.
    @Published public var editorTextSize: MarkdownEditorTextSize { didSet { store(editorTextSize.rawValue, "editorTextSize") } }
    /// The space between the source editor's lines.
    @Published public var editorLineSpacing: MarkdownEditorLineSpacing {
        didSet { store(editorLineSpacing.rawValue, "editorLineSpacing") }
    }

    // MARK: Go to Location (⇧⌘G)

    /// Which files the list under the path lists besides folders.
    @Published public var goToFiles: MarkdownGoToFiles { didSet { store(goToFiles.rawValue, "goToFiles") } }
    /// Names that start with a dot are listed from the first letter. Off: only once the typed name starts with a dot.
    @Published public var goToShowsHidden: Bool { didSet { store(goToShowsHidden, "goToShowsHidden") } }
    /// The file sidebar lists names that start with a dot. Off: only those on the way to a note it reveals.
    @Published public var treeShowsHidden: Bool { didSet { store(treeShowsHidden, "treeShowsHidden") } }
    /// The files opened lately head the list while the field still holds the folder it opened with.
    @Published public var goToRecents: Bool { didSet { store(goToRecents, "goToRecents") } }
    /// The folder the field holds when it opens.
    @Published public var goToStartsIn: MarkdownGoToStart { didSet { store(goToStartsIn.rawValue, "goToStartsIn") } }
    /// A kept tab or the preview tab for the file picked.
    @Published public var goToOpensAs: MarkdownGoToOpen { didSet { store(goToOpensAs.rawValue, "goToOpensAs") } }

    // MARK: Git

    /// Every git control: the file's state, the gutter, the Changes mode, the history and the tree marks. A note
    /// outside a repository shows none of them either way.
    @Published public var git: Bool { didSet { store(git, "git") } }
    /// Bars beside the lines that differ from HEAD, in the editor and on the page.
    @Published public var gitGutter: Bool { didSet { store(gitGutter, "gitGutter") } }
    /// M, A, U and D marks on file tree rows and tabs, and a dot on folders that hold changes.
    @Published public var gitTreeDecorations: Bool { didSet { store(gitTreeDecorations, "gitTreeDecorations") } }
    /// Which agent session and turn wrote a changed line (GenesisTools' `tools agents blame`).
    @Published public var gitAgentAttribution: Bool { didSet { store(gitAgentAttribution, "gitAgentAttribution") } }
    /// The scope the Changes mode opens with.
    @Published public var gitDefaultScope: GitFileScope { didSet { store(gitDefaultScope.rawValue, "gitDefaultScope") } }

    /// One switch for a part of the git integration: its own setting, and only while git as a whole is on.
    public func gitShows(_ part: KeyPath<GenesisKitMarkdownConfiguration, Bool>) -> Bool {
        git && self[keyPath: part]
    }

    // MARK: Sharing and export

    /// Where a dashboard share link opens.
    @Published public var shareOpensIn: MarkdownShareBrowser { didSet { store(shareOpensIn.rawValue, "shareOpensIn") } }
    /// A saved PDF is shown in Finder, which comes to the front. Off: a note says it was saved.
    @Published public var revealSavedPDF: Bool { didSet { store(revealSavedPDF, "revealSavedPDF") } }

    // MARK: Path actions

    /// What a folder offers (a path segment, a tree folder), in menu order.
    @Published public var folderActions: [PathAction] = PathAction.folderDefaults
    /// What a file offers (the last path segment, a tree file, a tab), in menu order.
    @Published public var fileActions: [PathAction] = PathAction.fileDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        func bool(_ key: String, _ fallback: Bool) -> Bool {
            defaults.object(forKey: Self.prefix + key) as? Bool ?? fallback
        }
        func double(_ key: String, _ fallback: Double) -> Double {
            defaults.object(forKey: Self.prefix + key) as? Double ?? fallback
        }
        func string(_ key: String) -> String? { defaults.string(forKey: Self.prefix + key) }
        hoverPreview = bool("hoverPreview", true)
        hoverPreviewDelay = double("hoverPreviewDelay", 1.0)
        wrapTabs = bool("wrapTabs", false)
        previewTabs = bool("previewTabs", true)
        tabGrouping = string("tabGrouping").flatMap(MarkdownTabGroupRule.init(rawValue:)) ?? .smart
        func int(_ key: String, _ fallback: Int) -> Int { defaults.object(forKey: Self.prefix + key) as? Int ?? fallback }
        tabGroupFrom = int("tabGroupFrom", 10)
        tabGroupMinimum = int("tabGroupMinimum", 2)
        tabGroupSplitAbove = int("tabGroupSplitAbove", 12)
        keptPages = int("keptPages", 4)
        prewarmNextTab = bool("prewarmNextTab", true)
        tabGroupRows = bool("tabGroupRows", false)
        wrapTabsMaxRows = int("wrapTabsMaxRows", 4)
        tabBarHeight = double("tabBarHeight", 0)
        tabGroupState = defaults.data(forKey: Self.prefix + "tabGroupState")
            .flatMap { try? JSONDecoder().decode(MarkdownTabGroupState.self, from: $0) } ?? MarkdownTabGroupState()
        contrast = string("contrast").flatMap(MarkdownContrast.init(rawValue:)) ?? .high
        toolbarLabels = string("toolbarLabels").flatMap(MarkdownToolbarLabels.init(rawValue:)) ?? .whenRoom
        treeFontScalesWithWidth = bool("treeFontScalesWithWidth", true)
        treeFontSize = double("treeFontSize", 13)
        headingAnchors = bool("headingAnchors", true)
        codeBlockBar = bool("codeBlockBar", true)
        stickySection = bool("stickySection", true)
        scrollbarMatchMarks = bool("scrollbarMatchMarks", true)
        taskClicks = string("taskClicks").flatMap(MarkdownTaskClicks.init(rawValue:)) ?? .saveAtOnce
        taskDoneStyle = string("taskDoneStyle").flatMap(MarkdownTaskDoneStyle.init(rawValue:)) ?? .dim
        pictureFolders = defaults.stringArray(forKey: Self.prefix + "pictureFolders") ?? []
        completeWhileTyping = bool("completeWhileTyping", true)
        editorTextSize = string("editorTextSize").flatMap(MarkdownEditorTextSize.init(rawValue:)) ?? .page
        editorLineSpacing = string("editorLineSpacing").flatMap(MarkdownEditorLineSpacing.init(rawValue:)) ?? .comfortable
        goToFiles = string("goToFiles").flatMap(MarkdownGoToFiles.init(rawValue:)) ?? .notes
        goToShowsHidden = bool("goToShowsHidden", false)
        treeShowsHidden = bool("treeShowsHidden", true)
        goToRecents = bool("goToRecents", true)
        goToStartsIn = string("goToStartsIn").flatMap(MarkdownGoToStart.init(rawValue:)) ?? .noteFolder
        goToOpensAs = string("goToOpensAs").flatMap(MarkdownGoToOpen.init(rawValue:)) ?? .tab
        git = bool("git", true)
        gitGutter = bool("gitGutter", true)
        gitTreeDecorations = bool("gitTreeDecorations", true)
        gitAgentAttribution = bool("gitAgentAttribution", true)
        gitDefaultScope = string("gitDefaultScope").flatMap(GitFileScope.init(rawValue:)) ?? .uncommitted
        shareOpensIn = string("shareOpensIn").flatMap(MarkdownShareBrowser.init(rawValue:)) ?? .brave
        revealSavedPDF = bool("revealSavedPDF", true)
    }

    private func store(_ value: Any, _ key: String) {
        defaults.set(value, forKey: Self.prefix + key)
    }
}
