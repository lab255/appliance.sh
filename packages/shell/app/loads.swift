// Loads pages as a preview does, one after the other and all with the same cookies, but
// without a window. Of each it says, in a line, `loaded`, `NSURLErrorDomain -1022` or
// whatever else it failed with, or `nothing`.
// What it may load is for the Info.plist of the app that it is in to say.

import WebKit

final class Pages: NSObject, WKNavigationDelegate {
  let view: WKWebView
  var left = Array(CommandLine.arguments.dropFirst())
  var turn = 0

  override init() {
    let configuration = WKWebViewConfiguration()
    // Not kept, so that it is the same each time.
    configuration.websiteDataStore = .nonPersistent()
    view = WKWebView(frame: NSRect(x: 0, y: 0, width: 300, height: 200), configuration: configuration)
    super.init()
    view.navigationDelegate = self
  }
  func next() {
    if left.isEmpty { exit(0) }
    turn += 1
    let now = turn
    view.load(URLRequest(url: URL(string: left.removeFirst())!))
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { if now == self.turn { self.say("nothing") } }
  }
  func say(_ what: String) {
    print(what)
    next()
  }
  func webView(_: WKWebView, didFinish _: WKNavigation!) { say("loaded") }
  func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: Error) {
    let error = error as NSError
    say("\(error.domain) \(error.code)")
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let pages = Pages()
pages.next()
app.run()
