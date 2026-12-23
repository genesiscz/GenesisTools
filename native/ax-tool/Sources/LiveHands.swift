import ApplicationServices
import Foundation
import SnapshotSupport

// Two hands of a live session that need no observed element: a menu item by its path, and a press that is prepared
// before its control exists.

/// `menu --path <JSON list of titles> [--press true]`. Without `--press` it only says what the path names.
struct MenuRequest: Equatable {
    let path: [String]
    let press: Bool

    init?(_ argv: [String]) {
        guard argv.count == 2 || argv.count == 4, argv[0] == "--path",
              let path = try? JSONDecoder().decode([String].self, from: Data(argv[1].utf8)),
              (1...6).contains(path.count), path.allSatisfy({ !comparableTitle($0).isEmpty }) else { return nil }
        if argv.count == 4 { guard argv[2] == "--press", argv[3] == "true" else { return nil } }
        self.path = path
        press = argv.count == 4
    }
}

/// A path that names no item. The titles beside it tell the caller what the menu does have.
private struct MenuMissing: Error {
    let message: String
    let choices: [String]
}

private struct MenuTarget {
    let element: AXUIElement
    let titles: [String]
    let enabled: Bool
    let opensMenu: Bool
}

extension LiveNotifications {
    /// Reads only the menus on the path and presses the item without opening a menu. The whole bar is read only for
    /// one title that names no menu.
    func menu(_ argv: [String], launch: Double, gate: SyntheticInputGate) -> [String: Any] {
        guard let request = MenuRequest(argv) else {
            return refusal(TapChanged(message: "menu needs --path <JSON list of 1 to 6 titles> [--press true]"))
        }
        do {
            guard (try? observedLaunch(pid)) == launch else { throw TapChanged(message: "the application instance changed") }
            let target = try menuTarget(request.path)
            var reply: [String: Any] = ["ok": true, "path": target.titles, "enabled": target.enabled]
            guard request.press else { return reply }

            guard !target.opensMenu else { throw TapChanged(message: "\"\(target.titles.last ?? "")\" opens a menu; name an item in it") }
            guard target.enabled else { throw TapChanged(message: "\"\(target.titles.last ?? "")\" is disabled") }
            try gate.check()
            reply.merge(press(target.element, sequence: revision)) { _, new in new }
            return reply
        } catch let missing as MenuMissing {
            var reply = refusal(TapChanged(message: missing.message))
            reply["choices"] = Array(missing.choices.prefix(40))
            return reply
        } catch {
            return refusal(error)
        }
    }

    private func menuTarget(_ path: [String]) throws -> MenuTarget {
        let source = menuReadSource()
        var titles: [String] = []
        var level: [AXUIElement]
        var inBar = false
        if let open = openContextMenu(pid, source: source) {
            level = try source.children(of: open)
        } else {
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 1)
            guard let bar = axAttribute(app, "AXMenuBar"), CFGetTypeID(bar) == AXUIElementGetTypeID() else {
                throw TapChanged(message: "the app has no menu bar")
            }
            // The first menu is the system's: Shut Down and Log Out live there, and no app needs it.
            level = Array(try source.children(of: bar as! AXUIElement).dropFirst())
            inBar = true
        }
        for (depth, wanted) in path.enumerated() {
            let names = level.map { source.attribute($0, "AXTitle") as? String ?? "" }
            let element: AXUIElement
            switch matchTitle(wanted, in: names) {
            case .found(let index):
                element = level[index]
                titles.append(names[index])
            case .several(let count):
                throw MenuMissing(message: "\(count) menu items are named \"\(wanted)\"", choices: names.filter { !$0.isEmpty })
            case .missing:
                if inBar && path.count == 1 {
                    let items = try menuItems(named: wanted, below: level, expired: source.expired)
                    if items.count == 1 { return items[0] }
                    if items.count > 1 {
                        throw MenuMissing(message: "\(items.count) menu items are named \"\(wanted)\"",
                                          choices: items.map { $0.titles.joined(separator: " > ") })
                    }
                }
                let place = titles.last.map { "the menu \"\($0)\"" } ?? "the menu bar"
                throw MenuMissing(message: "\(place) has no \"\(wanted)\"", choices: names.filter { !$0.isEmpty })
            }
            let menus = try source.children(of: element)
            if depth == path.count - 1 {
                return MenuTarget(element: element, titles: titles,
                                  enabled: (source.attribute(element, "AXEnabled") as? NSNumber)?.boolValue != false,
                                  opensMenu: !menus.isEmpty)
            }
            guard let menu = menus.first else { throw TapChanged(message: "\"\(names.first { $0 == titles.last } ?? wanted)\" has no menu") }
            level = try source.children(of: menu)
        }
        throw TapChanged(message: "the menu path is empty")
    }

    /// Every item of this name in the menus of the bar. One call reads the title, the state and the submenu of an
    /// item, because a large app has a thousand of them.
    private func menuItems(named wanted: String, below bar: [AXUIElement], expired: () -> Bool) throws -> [MenuTarget] {
        let comparable = comparableTitle(wanted)
        let attributes = ["AXTitle", "AXEnabled", "AXChildren", "AXRole"] as CFArray
        var found: [MenuTarget] = []
        func search(_ element: AXUIElement, _ above: [String]) throws {
            if expired() { throw TapChanged(message: "the menus took too long to read") }
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, attributes, [], &raw) == .success,
                  let values = raw as? [Any], values.count == 4 else { return }
            let children = values[2] as? [AXUIElement] ?? []
            if values[3] as? String == "AXMenu" {
                for child in children { try search(child, above) }
                return
            }
            guard let title = values[0] as? String, !title.isEmpty, above.count < 6 else { return }
            let titles = above + [title]
            if above.count > 0 && children.isEmpty && comparableTitle(title) == comparable {
                found.append(MenuTarget(element: element, titles: titles, enabled: (values[1] as? NSNumber)?.boolValue != false,
                                        opensMenu: false))
            }
            for child in children { try search(child, titles) }
        }
        for menu in bar { try search(menu, []) }
        return exactFirst(found, named: wanted) { $0.titles.last ?? "" }
    }

    /// Waits for a text in this window and presses a control the moment it is there. The caller chose both before
    /// the event, so nothing outside this process is asked between them. A wait that ends says `fired: false`, and
    /// `replaced: true` when another element took the place of the control that the caller checked.
    func react(_ argv: [String], launch: Double, gate: SyntheticInputGate) -> [String: Any] {
        guard let request = ReactionRequest(argv) else {
            return refusal(TapChanged(message: "react needs <1 to 5000 ms> --when <text> --label <name> [--role <role> [--identifier <id>] [--element <n>]]"))
        }
        guard request.element.map(elements.indices.contains) != false else {
            return refusal(TapChanged(message: "the last observation has no element \(request.element ?? 0)"))
        }
        let end = ProcessInfo.processInfo.systemUptime + Double(request.milliseconds) / 1000
        do {
            while true {
                try gate.check()
                guard (try? observedLaunch(pid)) == launch else { throw TapChanged(message: "the application instance changed") }
                beginRead()
                let seen = ProcessInfo.processInfo.systemUptime
                let (choice, found) = reactionChoice(request)
                switch choice {
                case .press(let index):
                    try gate.check()
                    var reply = press(found[index], sequence: revision)
                    reply["fired"] = true
                    reply["reactMs"] = (ProcessInfo.processInfo.systemUptime - seen) * 1000
                    return reply
                case .replaced: return ["ok": true, "fired": false, "replaced": true, "sequence": revision]
                case .several(let count): throw TapChanged(message: "\(count) controls are named \"\(request.label)\"")
                case .wait: break
                }
                let left = Int((end - ProcessInfo.processInfo.systemUptime) * 1000)
                guard left > 0 else { return ["ok": true, "fired": false, "sequence": revision] }
                // The app may say nothing about a new view, so the wait stays short. A read costs it time, so a
                // slow window is read at most half of the time.
                let cost = Int((ProcessInfo.processInfo.systemUptime - seen) * 1000)
                _ = changed(milliseconds: min(left, max(25, cost)))
            }
        } catch {
            return refusal(error)
        }
    }

    private func reactionChoice(_ request: ReactionRequest) -> (ReactionChoice, [AXUIElement]) {
        let checked = request.element.map { self.elements[$0] }
        let children = axChildren(window)
        // A sheet has the window to itself.
        let sheet = children.last { axStringAttribute($0, "AXRole") == "AXSheet" }
        // Only scroll areas clip: a popover or a sheet may reach outside its window and is still seen.
        var stack: [(element: AXUIElement, depth: Int, clip: CGRect)] =
            (sheet.map { [$0] } ?? children).reversed().map { ($0, 1, CGRect.infinite) }
        var found: [ReactionElement] = []
        var elements: [AXUIElement] = []
        let displays = activeDisplayBounds()
        let names = ["AXRole", "AXTitle", "AXDescription", "AXIdentifier", "AXEnabled", "AXChildren", "AXPosition", "AXSize"]
        while let (element, depth, clip) = stack.popLast(), elements.count < 4000 {
            var raw: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &raw) == .success,
                  let read = raw as? [AnyObject], read.count == names.count else { continue }
            let values = Dictionary(uniqueKeysWithValues: zip(names, read))
            func text(_ name: String) -> String? { values[name].flatMap { snapshotValue($0) } }
            let role = text("AXRole")
            // Only a label shows its value in full. The value of a text area can be a whole document.
            let value = role == "AXStaticText" ? axStringAttribute(element, "AXValue") : nil
            let identity = TapIdentity(role: role, title: text("AXTitle"), description: text("AXDescription"),
                                       identifier: text("AXIdentifier"), value: value)
            let frame = Self.frame(position: values["AXPosition"], size: values["AXSize"])
            elements.append(element)
            found.append(ReactionElement(label: identity.label, text: value ?? "",
                                         enabled: (values["AXEnabled"] as? NSNumber)?.boolValue != false && role != "AXStaticText",
                                         onView: isReadable(role: role, frame: frame, clip: clip, displays: displays),
                                         role: identity.role,
                                         identifier: identity.identifier,
                                         isChecked: checked.map { CFEqual($0, element) } ?? true))
            let inner = reactionClip(clip, role: role, frame: frame)
            // A busy app: the next poll reads this list again. To ask it for every row would make it busier.
            let list: LongList?
            do { list = try LongList(element, role: role, source: LiveHierarchySource()) } catch { continue }
            if depth < 50, let children = list?.children ?? values["AXChildren"] as? [AXUIElement] {
                stack.append(contentsOf: children.reversed().map { ($0, depth + 1, inner) })
            }
        }
        return (request.choose(in: found) { axActionNames(elements[$0]).contains("AXPress") }, elements)
    }

    /// nil when the app gave no place or no size for the element.
    private static func frame(position: AnyObject?, size: AnyObject?) -> CGRect? {
        guard let position, let size, CFGetTypeID(position) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }
}
