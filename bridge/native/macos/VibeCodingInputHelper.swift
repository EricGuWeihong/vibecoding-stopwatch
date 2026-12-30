import AppKit
import ApplicationServices
import Foundation

/// Delivers reviewed Watch dictation into whatever window currently has focus.
///
/// Pasting rather than synthesising each character is deliberate: the transcripts
/// are Chinese, and `CGEventKeyboardSetUnicodeString` delivers CJK unreliably
/// across applications while a paste is atomic. The trade-off is that the general
/// pasteboard is borrowed for the duration, so it is snapshotted and restored.
///
/// Return is never synthesised. The Watch shows the text and the person at the
/// keyboard decides whether to send it, which keeps a mis-focused window from
/// silently submitting anything.

/// Restoring before the target has read the pasteboard makes it paste the *previous*
/// clipboard instead of the transcript, so the wait ends on evidence where there
/// is any: `pasteSettleTimeout` bounds a read-back poll that stops as soon as the
/// text is observed in the field. An application that exposes no text gives no
/// evidence to wait for, so it gets `pasteRestoreDelay` as a floor instead - and
/// that floor is the whole guarantee for Electron targets, so it errs long.
private let pasteRestoreDelay = 1.0
private let pasteSettleTimeout = 2.0
private let pasteReadBackPoll = 0.05
/// Activation reports success as soon as the application is frontmost, which is
/// before its window has given an input field key focus. A paste into that gap is
/// delivered to no editable element at all.
///
/// Short on purpose. A Chromium application builds its accessibility tree only
/// after being asked to, so its composer is invisible here for the whole wait
/// and then resolves the moment the paste has happened - measured as
/// `verified=true editable=false role=AXTextArea` on Claude Desktop, a delivery
/// that landed while this had just spent 1.5s concluding there was nowhere to
/// put it. Waiting longer for evidence that arrives too late to use only
/// lengthened every send; the paste that follows is what actually decides it.
private let focusSettleTimeout = 0.4

private struct HelperError: Error {
    let message: String
    let hint: String
}

private func emit(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]),
          let text = String(data: data, encoding: .utf8) else {
        FileHandle.standardError.write(Data("{\"error\":\"unserialisable result\"}\n".utf8))
        exit(70)
    }
    print(text)
}

private func fail(_ error: HelperError) -> Never {
    guard let data = try? JSONSerialization.data(
        withJSONObject: ["error": error.message, "hint": error.hint], options: [.sortedKeys]),
        var text = String(data: data, encoding: .utf8) else {
        exit(70)
    }
    text.append("\n")
    FileHandle.standardError.write(Data(text.utf8))
    exit(1)
}

private let accessibilityHint =
    "Grant Accessibility to this helper in System Settings > Privacy & Security > Accessibility, " +
    "then retry. The grant is bound to this exact binary, so it must be re-granted if the helper is rebuilt."

private func requireAccessibility() throws {
    // Checked without prompting: the Bridge is a background service, so a modal
    // prompt nobody is looking at would just hang the request.
    if !AXIsProcessTrusted() {
        throw HelperError(message: "accessibility_denied", hint: accessibilityHint)
    }
}

private func frontmostApplication() throws -> NSRunningApplication {
    guard let app = NSWorkspace.shared.frontmostApplication else {
        throw HelperError(message: "no_frontmost_application",
                          hint: "No application currently holds focus. Click into the target window and retry.")
    }
    return app
}

/// Snapshots every representation of every item so a restore does not silently
/// downgrade a copied image or rich text to nothing.
private func snapshotPasteboard(_ pasteboard: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
    (pasteboard.pasteboardItems ?? []).map { item in
        var representations: [NSPasteboard.PasteboardType: Data] = [:]
        for type in item.types {
            if let data = item.data(forType: type) { representations[type] = data }
        }
        return representations
    }
}

private func restorePasteboard(_ pasteboard: NSPasteboard, _ snapshot: [[NSPasteboard.PasteboardType: Data]]) {
    pasteboard.clearContents()
    guard !snapshot.isEmpty else { return }
    let items = snapshot.map { representations -> NSPasteboardItem in
        let item = NSPasteboardItem()
        for (type, data) in representations { item.setData(data, forType: type) }
        return item
    }
    pasteboard.writeObjects(items)
}

private func sendCommandV() throws {
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        throw HelperError(message: "event_source_unavailable",
                          hint: "Could not create a keyboard event source. Retry, and check Accessibility is granted.")
    }
    let virtualKeyV: CGKeyCode = 0x09
    guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: virtualKeyV, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: virtualKeyV, keyDown: false) else {
        throw HelperError(message: "event_creation_failed",
                          hint: "Could not synthesise the paste keystroke. Retry, and check Accessibility is granted.")
    }
    keyDown.flags = .maskCommand
    keyUp.flags = .maskCommand
    keyDown.post(tap: .cghidEventTap)
    keyUp.post(tap: .cghidEventTap)
}

/// Confirms the paste actually landed, without ever reporting what the field holds.
///
/// Only a boolean leaves this function. The focused field may contain anything -
/// someone else's document, a password - so its contents are compared in place
/// and discarded. Returns nil when the application does not expose its value to
/// the Accessibility API, which is common for Electron-based apps.
private func textLandedInFocusedField(_ text: String) -> Bool? {
    let system = AXUIElementCreateSystemWide()
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let element = focused else {
        return nil
    }
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element as! AXUIElement, kAXValueAttribute as CFString, &value) == .success,
          let contents = value as? String else {
        return nil
    }
    // A trailing newline or surrounding text is fine; the question is only
    // whether what we sent is now in the field.
    return contents.contains(text)
}

/// Single-line, control-free text. Mirrors `sanitizeDictationText` in the Bridge.
///
/// The Bridge already does this before calling the helper. It is repeated here
/// because this is the last point before the text becomes a paste, and a line
/// break or an escape there is a command to the receiving application: every
/// line break and tab folds to one space, and every other C0/C1 control
/// character is dropped. Ordinary spaces are kept.
private func sanitizePasteText(_ text: String) -> String {
    let lineBreaks: Set<UInt32> = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029]
    var scalars = String.UnicodeScalarView()
    var pendingBreak = false
    for scalar in text.unicodeScalars {
        let value = scalar.value
        if lineBreaks.contains(value) {
            pendingBreak = true
            continue
        }
        if value < 0x20 || (value >= 0x7F && value <= 0x9F) { continue }
        if pendingBreak {
            // A break and the spaces around it become exactly one space.
            if value == 0x20 { continue }
            while let last = scalars.last, last.value == 0x20 { scalars.removeLast() }
            if !scalars.isEmpty { scalars.append(" ") }
            pendingBreak = false
        }
        scalars.append(scalar)
    }
    return String(scalars).trimmingCharacters(in: CharacterSet(charactersIn: " "))
}

private func readStdinText() throws -> String {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let decoded = String(data: data, encoding: .utf8) else {
        throw HelperError(message: "input_not_utf8", hint: "Send the text to paste on stdin as UTF-8.")
    }
    let text = sanitizePasteText(decoded)
    guard !text.isEmpty else {
        throw HelperError(message: "input_empty", hint: "Send the text to paste on stdin as UTF-8.")
    }
    return text
}

/// Roles that accept a paste. Anything else focused means the keystroke would be
/// delivered to a list, a button or a web view container and quietly do nothing.
private let editableRoles: Set<String> = [
    kAXTextAreaRole as String, kAXTextFieldRole as String, kAXComboBoxRole as String,
]

/// Containers that can carry a selection range without being where text goes.
/// Chromium reports one on the web area itself, which would otherwise win the
/// search below and hand the paste to the page rather than to its composer.
private let containerRoles: Set<String> = [
    "AXWebArea", "AXGroup", "AXScrollArea", "AXSplitGroup",
    kAXWindowRole as String, kAXApplicationRole as String,
]

/// Whether a paste can land in `element`.
///
/// Role alone is not enough - Claude Desktop's composer is none of the three
/// above yet reads its text back after a paste - but "the value can be written"
/// is far too much: a splitter's value is its position and a button's is its
/// state. Accepting those focused the sidebar divider and the paste went
/// nowhere, measured as `role=AXSplitter` and `role=AXButton` on deliveries
/// that landed nothing. What both must hold is a selection inside text the
/// element itself carries.
private func acceptsTypedText(_ element: AXUIElement) -> Bool {
    let role = axRole(element)
    if let role, editableRoles.contains(role) { return true }
    if let role, containerRoles.contains(role) { return false }
    var range: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString,
                                        &range) == .success else {
        return false
    }
    // A control can report a range; only a text holder reports text with it.
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value) == .success,
          value as? String != nil else {
        return false
    }
    return true
}

private func axRole(_ element: AXUIElement) -> String? {
    var role: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success else {
        return nil
    }
    return role as? String
}

private func focusedElement() -> AXUIElement? {
    var focused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(AXUIElementCreateSystemWide(),
                                        kAXFocusedUIElementAttribute as CFString, &focused) == .success,
          let element = focused else {
        return nil
    }
    return (element as! AXUIElement)
}

/// Finds the first editable descendant, breadth first.
///
/// Bounded on purpose: a web view can present thousands of elements and an
/// unbounded walk would turn a missing composer into a hang rather than a
/// refusal. The bound was 600, which is the whole budget spent on a chat
/// transcript before the walk ever reaches the composer underneath it - so it
/// is sized for a conversation window rather than for a shallow native form.
private func firstEditableDescendant(_ root: AXUIElement, limit: Int = 4_000) -> AXUIElement? {
    var queue: [AXUIElement] = [root]
    var visited = 0
    // A named text role outranks anything merely carrying a selection, and the
    // walk has to finish before settling for the latter: taking the first match
    // of either kind let a control near the top of the window beat the composer
    // underneath it.
    var carriesText: AXUIElement? = nil
    while !queue.isEmpty && visited < limit {
        let element = queue.removeFirst()
        visited += 1
        if let role = axRole(element), editableRoles.contains(role) {
            return element
        }
        if carriesText == nil && acceptsTypedText(element) {
            carriesText = element
        }
        var children: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success,
           let list = children as? [AXUIElement] {
            queue.append(contentsOf: list)
        }
    }
    return carriesText
}

/// Asks a Chromium-based application to expose its web content to this process.
///
/// Chromium builds an accessibility tree only once a client asks for one, so an
/// Electron composer - Claude Desktop's among them - is absent from the search
/// below and the paste is aimed at a window with no reachable field: measured as
/// `editableFocused=false` on a delivery the Bridge still reported as sent,
/// because the keystroke itself cannot fail. The attribute is Chromium's own
/// opt-in; a native application simply refuses to set it, which is harmless.
private func enableWebContentAccessibility(_ app: NSRunningApplication) {
    let application = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(application, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

/// Makes sure a paste has somewhere to land in `app`.
///
/// Waits for the window to settle first, since activation runs ahead of key
/// focus. If what ends up focused is not editable, the application's focused
/// window is searched for a composer and that is focused explicitly - which is
/// what a person does by clicking into it before pasting. Reports whether an
/// editable element is focused; the caller still pastes either way, because some
/// applications expose nothing to the Accessibility API and paste correctly
/// regardless.
@discardableResult
private func ensureEditableFocus(_ app: NSRunningApplication) -> Bool {
    enableWebContentAccessibility(app)
    let deadline = Date().addingTimeInterval(focusSettleTimeout)
    repeat {
        if let element = focusedElement(), acceptsTypedText(element) {
            return true
        }
        Thread.sleep(forTimeInterval: 0.05)
    } while Date() < deadline

    let application = AXUIElementCreateApplication(app.processIdentifier)
    var window: CFTypeRef?
    let haveWindow =
        AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString, &window) == .success
    guard haveWindow, let focusedWindow = window else { return false }
    guard let editable = firstEditableDescendant(focusedWindow as! AXUIElement) else { return false }
    AXUIElementSetAttributeValue(editable, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    // Setting focus is a request, not a guarantee; confirm rather than assume.
    if let element = focusedElement(), acceptsTypedText(element) {
        return true
    }
    return false
}

private func runPaste(expectedBundleId: String?) throws {
    try requireAccessibility()
    let text = try readStdinText()
    let target = try frontmostApplication()

    // Focus can move between the Watch showing the target and the person pressing
    // Send. Pasting into whatever happens to be focused at that moment would put
    // the transcript somewhere nobody chose, so a mismatch refuses instead.
    if let expected = expectedBundleId, expected != target.bundleIdentifier {
        throw HelperError(
            message: "focus_changed",
            hint: "Focus moved to \(target.localizedName ?? "another window") before sending. " +
                  "Click back into the intended window and retry.")
    }

    // Raising an application does not give its composer key focus, and Cmd+V with
    // nothing editable focused is delivered to no field at all - which is how a
    // target could be brought to the front and still receive nothing.
    let editableFocused = ensureEditableFocus(target)

    let pasteboard = NSPasteboard.general
    let snapshot = snapshotPasteboard(pasteboard)
    pasteboard.clearContents()
    guard pasteboard.setString(text, forType: .string) else {
        restorePasteboard(pasteboard, snapshot)
        throw HelperError(message: "pasteboard_write_failed",
                          hint: "Could not place the text on the pasteboard. Retry.")
    }

    try sendCommandV()
    // The paste is asynchronous in the target application, so the borrowed
    // pasteboard has to outlive the keystroke. Waiting a fixed span and restoring
    // regardless is what let a slow application read the restored clipboard and
    // insert the *previous* contents, so the poll below ends on the text actually
    // appearing and only falls back to the floor when nothing can be observed.
    var landed: Bool? = nil
    let settleDeadline = Date().addingTimeInterval(pasteSettleTimeout)
    while true {
        Thread.sleep(forTimeInterval: pasteReadBackPoll)
        let observed = textLandedInFocusedField(text)
        if observed == true { landed = true; break }
        if observed == nil {
            // The application exposes no text, so no arrival will ever be
            // observed here. Hold the pasteboard for the floor instead of
            // polling out the full timeout, and report "unknown" as before.
            landed = nil
            Thread.sleep(forTimeInterval: pasteRestoreDelay)
            break
        }
        landed = false
        if Date() >= settleDeadline { break }
    }
    restorePasteboard(pasteboard, snapshot)

    var result: [String: Any] = [
        "ok": true,
        "app": target.localizedName ?? "",
        "bundleId": target.bundleIdentifier ?? "",
        "characters": text.count,
    ]
    // Three states on purpose: an application that does not expose its text to
    // the Accessibility API is "unknown", which must not be reported as failure
    // and must not be reported as success either.
    if let landed { result["verified"] = landed }
    // Separate from `verified`: this says whether there was an editable field to
    // paste into at all, which is the difference between "the application hid the
    // result" and "the keystroke had no destination".
    result["editableFocused"] = editableFocused
    // Names what the keystroke was aimed at. Without it a refused paste says
    // only that no field was found, never which element the application had
    // focused instead - which is the one fact that identifies the application's
    // composer when the search misses it.
    if let element = focusedElement(), let role = axRole(element) { result["focusedRole"] = role }
    emit(result)
}

/// Brings a named application forward so dictation lands where the Watch chose,
/// rather than wherever the cursor happened to be. Only an already-running
/// application is activated: launching one on the wearer's behalf would be a far
/// larger action than delivering text, and a provider that is not running is a
/// state the Watch should report rather than silently change.
private func runActivate(bundleId: String) throws {
    try requireAccessibility()
    guard !bundleId.isEmpty else {
        throw HelperError(message: "missing_bundle_id", hint: "Pass the bundle id of the application to activate.")
    }
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
    guard let app = running.first else {
        throw HelperError(message: "application_not_running",
                          hint: "That application is not running on this computer. Open it and retry.")
    }
    // A background-only helper is not permitted to pull another application
    // forward with `activate` alone, so the request goes through LaunchServices
    // against the bundle already on disk. The app is running, so this brings it
    // forward rather than starting a second copy.
    app.activate(options: [.activateAllWindows])
    if let url = app.bundleURL {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        let done = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, _ in done.signal() }
        _ = done.wait(timeout: .now() + 2.0)
    }
    // Activation is asynchronous; the caller pastes next and a paste into the
    // previous window would be worse than a slightly slower send.
    let deadline = Date().addingTimeInterval(2.0)
    while Date() < deadline {
        if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleId { break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    let frontmost = NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? ""
    guard frontmost == bundleId else {
        throw HelperError(message: "activation_refused",
                          hint: "\(app.localizedName ?? bundleId) did not come to the front. Click it once and retry.")
    }
    emit(["ok": true, "app": app.localizedName ?? "", "bundleId": bundleId])
}

private func postKey(_ virtualKey: CGKeyCode, flags: CGEventFlags = []) throws {
    guard let source = CGEventSource(stateID: .hidSystemState),
          let keyDown = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: false) else {
        throw HelperError(message: "event_creation_failed",
                          hint: "Could not synthesise the keystroke. Retry, and check Accessibility is granted.")
    }
    keyDown.flags = flags
    keyUp.flags = flags
    keyDown.post(tap: .cghidEventTap)
    keyUp.post(tap: .cghidEventTap)
}

/// Submits whatever the focused field currently holds.
///
/// The Watch cannot see that field - Electron apps expose nothing to the
/// Accessibility API - so this trusts that the wearer looked at the screen before
/// pressing Enter. That is a deliberate choice recorded in the decision log: the
/// rule against synthesising Return covers *automatic* submission, and this is a
/// person pressing a key having seen where the text landed.
private func runEnter() throws {
    try requireAccessibility()
    let target = try frontmostApplication()
    try postKey(0x24)  // Return
    emit(["ok": true, "app": target.localizedName ?? "", "bundleId": target.bundleIdentifier ?? ""])
}

/// Clears the focused field with select-all then delete.
///
/// This removes everything in the field, not only what was dictated: the two
/// cannot be told apart from outside the application. Destructive and not
/// undoable from here, which is why it is bound to an explicit key rather than
/// happening as part of any delivery.
private func runClear() throws {
    try requireAccessibility()
    let target = try frontmostApplication()
    try postKey(0x00, flags: .maskCommand)  // Cmd+A
    Thread.sleep(forTimeInterval: 0.08)
    try postKey(0x33)                       // Delete
    emit(["ok": true, "app": target.localizedName ?? "", "bundleId": target.bundleIdentifier ?? ""])
}

private func runFrontmost() throws {
    let target = try frontmostApplication()
    emit([
        "app": target.localizedName ?? "",
        "bundleId": target.bundleIdentifier ?? "",
        "trusted": AXIsProcessTrusted(),
    ])
}

private func runCheck() {
    let trusted = AXIsProcessTrusted()
    emit(["trusted": trusted, "hint": trusted ? "" : accessibilityHint])
}

/// Setup-only counterpart to `check`: this one deliberately prompts, which is
/// what adds the helper to the Accessibility list so it only has to be switched
/// on rather than hunted down inside a hidden Library folder. The Bridge never
/// calls this - a modal nobody is watching would just stall a voice submit.
private func runRequestAccess() {
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    let trusted = AXIsProcessTrustedWithOptions(options)
    emit([
        "trusted": trusted,
        "hint": trusted
            ? ""
            : "macOS has listed this helper under Privacy & Security > Accessibility. Switch it on, then run check again.",
    ])
}

/// Deletes exactly `count` editable units backwards from the caret.
///
/// Reset used to be Cmd+A then Delete, which empties the field - including
/// anything the wearer had typed before dictating. Removing only what was just
/// inserted lets a correction be retried without losing the surrounding draft.
///
/// The count is in grapheme clusters, the unit a Delete keypress removes in
/// every field that matters here, and it is bounded so a malformed request can
/// never turn into an unbounded stream of deletions.
private func runBackspace(count: Int, expectedBundleId: String?) throws {
    try requireAccessibility()
    let target = try frontmostApplication()
    if let expected = expectedBundleId, !expected.isEmpty,
       target.bundleIdentifier != expected {
        throw HelperError(message: "focus_changed",
                          hint: "The front application changed. Click back into it and retry.")
    }
    guard count > 0, count <= 4000 else {
        throw HelperError(message: "invalid_count",
                          hint: "The number of characters to remove is out of range.")
    }
    for _ in 0 ..< count {
        try postKey(0x33)
        Thread.sleep(forTimeInterval: 0.004)
    }
    emit(["ok": true, "app": target.localizedName ?? "", "bundleId": target.bundleIdentifier ?? "",
          "removed": count])
}

@main
struct VibeCodingInputHelper {
    static func main() {
        let command = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
        do {
            switch command {
            case "paste":
                let expected = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : nil
                try runPaste(expectedBundleId: expected)
            case "activate":
                try runActivate(bundleId: CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "")
            case "enter": try runEnter()
            case "clear": try runClear()
            case "backspace":
                let count = CommandLine.arguments.count > 2 ? Int(CommandLine.arguments[2]) ?? 0 : 0
                let expected = CommandLine.arguments.count > 3 ? CommandLine.arguments[3] : nil
                try runBackspace(count: count, expectedBundleId: expected)
            case "frontmost": try runFrontmost()
            case "check": runCheck()
            case "request-access": runRequestAccess()
            default:
                throw HelperError(message: "unknown_command",
                                  hint: "Use one of: check, request-access, frontmost, activate <bundleId>, paste [expectedBundleId], enter, clear, backspace <count> [expectedBundleId].")
            }
        } catch let error as HelperError {
            fail(error)
        } catch {
            fail(HelperError(message: "unexpected_failure", hint: error.localizedDescription))
        }
    }
}
