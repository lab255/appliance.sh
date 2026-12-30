// For package.test.mjs. The processes of the app with this identifier, as macOS
// lists them, with the number of the largest window of each on the screen.
// With `quit` it first asks the windows to quit, or with `quit-launcher` what
// started them, as a computer that shuts down does.
import AppKit

typealias Responsible = @convention(c) (pid_t) -> pid_t
let responsible = unsafeBitCast(
  dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid")!, to: Responsible.self)
let identifier = CommandLine.arguments[1]
let all = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
switch CommandLine.arguments.dropFirst(2).first {
case "quit": all.filter { $0.activationPolicy == .regular }.forEach { $0.terminate() }
case "quit-launcher": all.filter { $0.activationPolicy != .regular }.forEach { $0.terminate() }
default: break
}
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
func area(_ window: [String: Any]) -> CGFloat {
  let frame = CGRect(dictionaryRepresentation: window[kCGWindowBounds as String] as! CFDictionary)!
  return frame.width * frame.height
}
let list = all.map { process -> [String: Any] in
  let own = windows.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == process.processIdentifier && area($0) > 100_000 }
  return [
    "pid": process.processIdentifier, "name": process.localizedName ?? "", "inDock": process.activationPolicy == .regular,
    // Whether macOS asks for permissions in its own name.
    "itself": responsible(process.processIdentifier) == process.processIdentifier, "active": process.isActive, "windows": own.count,
    "window": own.max { area($0) < area($1) }?[kCGWindowNumber as String] ?? 0,
  ]
}
print(String(decoding: try! JSONSerialization.data(withJSONObject: list), as: UTF8.self))
