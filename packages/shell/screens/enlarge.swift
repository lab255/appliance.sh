// Makes the screen large enough for the widest window. For CI's own Macs,
// whose screen is 1024 by 768. It lasts until the session ends.
import CoreGraphics
import Foundation

let screen = CGMainDisplayID()
let modes = (CGDisplayCopyAllDisplayModes(screen, nil) as? [CGDisplayMode] ?? []).filter { $0.isUsableForDesktopGUI() }
let enough = modes.filter { $0.width >= 1200 && $0.height >= 800 }.min { $0.width * $0.height < $1.width * $1.height }
guard let mode = enough else {
  print("No mode is large enough: \(modes.map { "\($0.width)x\($0.height)" })")
  exit(1)
}
var change: CGDisplayConfigRef?
CGBeginDisplayConfiguration(&change)
CGConfigureDisplayWithDisplayMode(change, screen, mode, nil)
let result = CGCompleteDisplayConfiguration(change, .forSession)
print("\(mode.width)x\(mode.height): \(result == .success ? "done" : "failed, \(result.rawValue)")")
exit(result == .success ? 0 : 1)
