# Experiment only. What GTK tells assistive technology about a window.
import sys
import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

pid, out = int(sys.argv[1]), sys.argv[2]
lines, unnamed = [], 0


def walk(node, depth):
    global unnamed
    role, name = node.get_role_name(), node.get_name()
    lines.append("  " * depth + f"{role} {name!r}")
    if role in ("button", "push button", "entry", "text", "combo box", "check box") and not name:
        unnamed += 1
    for n in range(node.get_child_count()):
        child = node.get_child_at_index(n)
        if child:
            walk(child, depth + 1)


desktop = Atspi.get_desktop(0)
for n in range(desktop.get_child_count()):
    app = desktop.get_child_at_index(n)
    if app and app.get_process_id() == pid:
        walk(app, 0)
open(out, "w").write("\n".join(lines) + "\n")
print(f"{len(lines)} accessible nodes, {unnamed} controls without a name")
