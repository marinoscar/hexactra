#!/usr/bin/env python3
"""X helper for the E57.1 spike: list top-level windows, focus the newest dialog and type a path with XTEST.

xdotool is the product's tool (an argument vector, never a shell). This container has no xdotool package, so the
spike sends the same kind of synthetic input (the XTEST extension) through python-xlib. Usage:
  xhelper.py list | type <path> | save <path> | enter | dismiss
"""
import json
import sys
import time

from Xlib import X, XK, display
from Xlib.ext import xtest

d = display.Display()
root = d.screen().root


def windows():
    out = []
    for w in root.query_tree().children:
        try:
            a = w.get_attributes()
            if a.map_state != X.IsViewable:
                continue
            g = w.get_geometry()
            name = w.get_wm_name()
            cls = w.get_wm_class()
            ttype = w.get_full_property(d.intern_atom("_NET_WM_WINDOW_TYPE"), X.AnyPropertyType)
            kind = [d.get_atom_name(v) for v in ttype.value] if ttype else []
            pid = w.get_full_property(d.intern_atom("_NET_WM_PID"), X.AnyPropertyType)
            parent = w.get_wm_transient_for()
            if name or cls:
                out.append({"id": w.id, "name": name, "class": list(cls) if cls else None, "type": kind, "pid": pid.value[0] if pid else None, "transientFor": parent.id if parent else None, "w": g.width, "h": g.height})
        except Exception:
            pass
    return out


def key(keysym, shift=False, ctrl=False):
    code = d.keysym_to_keycode(keysym)
    if code == 0:
        raise SystemExit(f"no keycode for keysym {keysym}")
    mods = [XK.XK_Shift_L] * shift + [XK.XK_Control_L] * ctrl
    for m in mods:
        xtest.fake_input(d, X.KeyPress, d.keysym_to_keycode(m))
    xtest.fake_input(d, X.KeyPress, code)
    xtest.fake_input(d, X.KeyRelease, code)
    for m in reversed(mods):
        xtest.fake_input(d, X.KeyRelease, d.keysym_to_keycode(m))
    d.sync()
    time.sleep(0.01)


NAMES = {"/": "slash", ".": "period", "-": "minus", "_": "underscore", " ": "space", "~": "asciitilde"}


def type_text(text):
    for ch in text:
        sym = XK.string_to_keysym(NAMES.get(ch, ch))
        if sym == 0:
            raise SystemExit(f"cannot type {ch!r}")
        code = d.keysym_to_keycode(sym)
        key(sym, shift=d.keycode_to_keysym(code, 0) != sym)


def dialog():
    """The file chooser: a viewable top-level window typed as a dialog (GTK sets _NET_WM_WINDOW_TYPE_DIALOG)."""
    found = [w for w in windows() if "_NET_WM_WINDOW_TYPE_DIALOG" in w["type"]]
    return found[-1] if found else None


cmd = sys.argv[1]
if cmd == "list":
    print(json.dumps({"windows": windows()}))
elif cmd in ("type", "save"):
    target = dialog()
    if not target:
        print(json.dumps({"typed": False, "reason": "no dialog window on the display"}))
        sys.exit(0)
    w = d.create_resource_object("window", target["id"])
    w.set_input_focus(X.RevertToParent, X.CurrentTime)  # there is no window manager under xvfb-run
    d.sync()
    time.sleep(0.3)
    if cmd == "type":
        key(XK.XK_l, ctrl=True)  # GTK open dialog: Ctrl+L opens the location field
    else:
        key(XK.XK_a, ctrl=True)  # GTK save dialog: the Name field has the focus; replace what it holds
    time.sleep(0.3)
    type_text(sys.argv[2])
    time.sleep(0.3)
    key(XK.XK_Return)
    time.sleep(0.5)
    print(json.dumps({"typed": True, "dialog": target, "stillOpen": dialog() is not None}))
elif cmd == "enter":
    target = dialog()
    if target:
        w = d.create_resource_object("window", target["id"])
        w.set_input_focus(X.RevertToParent, X.CurrentTime)
        d.sync()
        time.sleep(0.3)
        key(XK.XK_Return)
        time.sleep(0.5)
    print(json.dumps({"pressed": bool(target), "stillOpen": dialog() is not None}))
elif cmd == "dismiss":
    n = 0
    while dialog() and n < 3:
        w = d.create_resource_object("window", dialog()["id"])
        w.set_input_focus(X.RevertToParent, X.CurrentTime)
        d.sync()
        key(XK.XK_Escape)
        time.sleep(0.4)
        n += 1
    print(json.dumps({"dismissed": n, "left": dialog() is not None}))
