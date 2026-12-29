// What macOS starts when a packaged Appliance is opened. It starts the bundled
// Node with bin/appliance-shell.mjs, which opens the windows, each in a process
// of its own. This stays with no window and no icon in the Dock: macOS sends
// what is meant for the app here, and it is passed on to the windows.
import AppKit

let app = NSApplication.shared
let bundle = Bundle.main
let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as! String
let programs = bundle.executableURL!.deletingLastPathComponent()

/// The same however it was opened: with nothing that makes Node load other code,
/// or that names other programs, and with the folders a terminal would look in.
func environment() -> [String: String] {
  let ours = ["APPLIANCE_", "ALUMINIUM_", "NODE_", "OPENSSL_", "SSL_", "BUN_", "DYLD_"]
  var all = ProcessInfo.processInfo.environment.filter { variable in !ours.contains { variable.key.hasPrefix($0) } }
  let command = try! JSONSerialization.data(withJSONObject: [programs.appendingPathComponent("appliance").path])
  all["APPLIANCE_CLI"] = String(decoding: command, as: UTF8.self)
  all["APPLIANCE_VM"] = bundle.resourceURL!.appendingPathComponent("vm-bin/appliance-vm").path

  // Opened from the Finder, there are only the system's own.
  var path = (all["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(separator: ":").map(String.init)
  for folder in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", NSHomeDirectory() + "/.local/bin"]
  where !path.contains(folder) && FileManager.default.fileExists(atPath: folder) {
    path.append(folder)
  }
  all["PATH"] = path.joined(separator: ":")
  return all
}

final class Launcher: NSObject, NSApplicationDelegate {
  private var windows: Process?
  private var leaving = false
  private var signals: [DispatchSourceSignal] = []

  func applicationDidFinishLaunching(_: Notification) {
    for number in [SIGTERM, SIGINT, SIGHUP] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      source.setEventHandler { app.terminate(nil) }
      source.resume()
      signals.append(source)
    }
    start()
  }

  private func start() {
    let node = Process()
    node.executableURL = programs.appendingPathComponent(bundle.object(forInfoDictionaryKey: "ApplianceNode") as! String)
    let shell = bundle.resourceURL!.appendingPathComponent("shell/bin/appliance-shell.mjs").path
    node.arguments = [shell] + CommandLine.arguments.dropFirst().filter { !$0.hasPrefix("-psn_") }
    node.environment = environment()
    node.terminationHandler = { ended in DispatchQueue.main.async { self.ended(ended.terminationStatus) } }
    do {
      try node.run()
      windows = node
      show(until: Date() + 30)
    } catch {
      ended(1)
    }
  }

  private func ended(_ status: Int32) {
    windows = nil
    if leaving { return app.reply(toApplicationShouldTerminate: true) }
    if status == 0 { exit(0) }
    let alert = NSAlert()
    alert.messageText = "\(name) ended unexpectedly"
    alert.informativeText = "Your apps and projects are not affected."
    alert.addButton(withTitle: "Open Again")
    alert.addButton(withTitle: "Close")
    app.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn { start() } else { exit(status) }
  }

  /// Bring the windows to the front, as soon as there are any.
  private func show(until end: Date = Date()) {
    let open = NSRunningApplication.runningApplications(withBundleIdentifier: bundle.bundleIdentifier!)
      .filter { $0.processIdentifier != getpid() && $0.activationPolicy == .regular }
    for window in open {
      if #available(macOS 14, *) {
        app.yieldActivation(to: window)
        window.activate(from: .current, options: .activateAllWindows)
      } else {
        window.activate(options: [.activateAllWindows, .activateIgnoringOtherApps])
      }
    }
    if open.isEmpty && Date() < end {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.show(until: end) }
    }
  }

  func applicationShouldHandleReopen(_: NSApplication, hasVisibleWindows _: Bool) -> Bool {
    show()
    return false
  }

  /// Quitting, also when the computer shuts down: the windows first.
  func applicationShouldTerminate(_: NSApplication) -> NSApplication.TerminateReply {
    guard let windows else { return .terminateNow }
    leaving = true
    windows.terminate()
    return .terminateLater
  }
}

let launcher = Launcher()
app.delegate = launcher
app.setActivationPolicy(.accessory)
app.run()
