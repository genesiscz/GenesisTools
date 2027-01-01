import AppKit
import GenesisKit

/// Owned by the widget delegate, including while the widget panels are hidden.
@MainActor
package final class AppMenuBar {
    /// The executable supplies the linked recorder part's menu before it starts the widget.
    package static var recorderMenu: (() -> NSMenu)?
    package static var keepRecorder: ((Bool) -> Void)?
    private let install: () -> (() -> Void)
    private var remove: (() -> Void)?

    init(install: @escaping () -> (() -> Void)) { self.install = install }

    convenience init() {
        self.init {
            let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
            item.autosaveName = "genesistools.app"
            item.button?.image = NSImage(systemSymbolName: "square.grid.2x2", accessibilityDescription: "GenesisTools")
            item.button?.toolTip = "GenesisTools"
            item.button?.setAccessibilityIdentifier("genesistools-status-item")
            item.menu = Self.makeMenu(installed: Set(AppParts.linked), recorderMenu: Self.recorderMenu) {
                WidgetLaunch.start($0)
            }
            if UserDefaults.standard.object(forKey: "NSStatusItem VisibleCC genesistools.app") == nil {
                item.isVisible = true
            }
            HubPerf.log("app: menu bar item installed (visible \(item.isVisible))")
            return { NSStatusBar.system.removeStatusItem(item) }
        }
    }

    func update(shown: Bool) {
        if shown {
            if remove == nil { remove = install() }
        } else {
            remove?()
            remove = nil
        }
    }

    static func makeMenu(installed: Set<String>, recorderMenu: (() -> NSMenu)?,
                         launch: @escaping ([String]) -> Void) -> NSMenu {
        var rows: [MenuButtonItem] = []
        var recorderIndex: Int?
        for row in AppMenuRow.declared {
            if let part = row.part, !installed.contains(part) { continue }
            switch row.opens {
            case .launch(let arguments): rows.append(.action(row.title, run: { launch(arguments) }))
            case .recorder: recorderIndex = rows.count
            }
        }
        let menu = MenuButtonPresenter.menu(rows)
        if let recorderIndex, let recorderMenu {
            let row = NSMenuItem(title: "Recorder", action: nil, keyEquivalent: "")
            row.submenu = recorderMenu()
            menu.insertItem(row, at: recorderIndex)
        }
        return menu
    }
}
