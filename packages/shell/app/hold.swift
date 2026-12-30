// For both.test.mjs: stops a program as soon as it is started, before it has done
// anything, and prints its number.
//
//   hold <program>      prints "ready" first, and gives up after half a minute
import Foundation

let wanted = CommandLine.arguments[1]
var numbers = [pid_t](repeating: 0, count: 8192)
var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
print("ready")
fflush(stdout)
let end = Date() + 30
while Date() < end {
  let count = Int(proc_listallpids(&numbers, Int32(numbers.count * MemoryLayout<pid_t>.size)))
  // The newest come first.
  for number in numbers.prefix(max(count, 0)) where number > 1 {
    guard proc_pidpath(number, &path, UInt32(path.count)) > 0, String(cString: path) == wanted else { continue }
    kill(number, SIGSTOP)
    print(number)
    exit(0)
  }
}
exit(1)
