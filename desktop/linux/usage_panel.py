#!/usr/bin/env python3
"""Ubuntu AppIndicator + native GTK panel. Uses only system Python packages."""
import json
import http.client
import math
import os
import threading
import time
import urllib.request
from datetime import datetime
from pathlib import Path


def quota(window, source, now=None, offline=False):
    now = time.time() if now is None else now
    if not isinstance(window, dict):
        return None
    pct, reset = window.get("used_percentage", window.get("usedPercentage")), window.get("resetsAt")
    if (type(pct) not in (int, float) or not math.isfinite(pct) or pct < 0 or
            type(reset) not in (int, float) or not math.isfinite(reset) or reset <= now or reset > 253402300799):
        return None
    try:
        captured = datetime.fromisoformat(source.get("capturedAt", "").replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError, AttributeError):
        captured = 0
    return {"percent": min(100, pct), "reset": reset,
            "stale": offline or bool(source.get("stale", True)) or now - captured > 900}


def providers(data, offline=False, now=None):
    snapshot = data.get("snapshot") or {}
    result = []
    for key, name, weekly, five, weekly_source, five_source in [
        ("claude", "Claude Code", snapshot.get("sevenDay"), snapshot.get("fiveHour"), snapshot, snapshot),
        ("codex", "Codex", data.get("codex"), data.get("codexFiveHour"), data.get("codex") or {}, data.get("codexFiveHour") or {}),
    ]:
        result.append({"id": key, "name": name, "weekly": quota(weekly, weekly_source, now, offline),
                       "five": quota(five, five_source, now, offline),
                       "pace": (weekly or {}).get("pace"), "throughput": ((five or {}).get("pace") or {}).get("recentTokensPerHour")})
    return result


def quota_tone(value):
    return "critical" if value >= 80 else "warning" if value >= 50 else "normal"


def percent(w):
    return f'{"~" if w["stale"] else ""}{math.floor(w["percent"] + 0.5)}%' if w else "—"


def remaining(w):
    if not w:
        return "Venter på ny måling"
    minutes = max(1, math.ceil((w["reset"] - time.time()) / 60))
    if minutes >= 1440:
        text = f"{minutes // 1440} d {minutes % 1440 // 60} t"
    elif minutes >= 60:
        text = f"{minutes // 60} t {minutes % 60} min"
    else:
        text = f"{minutes} min"
    return "Nullstilles om " + text + (" · eldre måling" if w["stale"] else "")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_limits(base):
    try:
        request = urllib.request.Request(base + "/api/limits", headers={"Accept": "application/json"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open(request, timeout=8) as response:
            raw = response.read(1048577)
            if len(raw) > 1048576:
                return None
            result = json.loads(raw)
            return result if isinstance(result, dict) and "snapshot" in result else None
    except (OSError, ValueError, http.client.HTTPException):
        return None


CSS = b"""
window.usage { background: #171b1d; color: #eef1e9; }
.usage headerbar { background: #202628; color: #eef1e9; border: none; box-shadow: none; }
.usage .heading { font-size: 25px; font-weight: bold; }
.usage .eyebrow { font-size: 10px; color: #9caaa7; letter-spacing: 2px; }
.usage .card { background: #22292b; border: 1px solid #35403f; border-radius: 15px; padding: 18px; }
.usage .name { font-size: 16px; font-weight: bold; }
.usage .claude .name { color: #eaa07c; }
.usage .codex .name { color: #74d2bd; }
.usage .muted { color: #a4b1af; font-size: 11px; }
.usage .percent { font-size: 23px; font-weight: bold; }
.usage .insight { color: #c9d3cf; font-size: 11px; }
.usage progressbar trough { min-height: 5px; background: #3b4544; border: none; border-radius: 3px; }
.usage progressbar progress { min-height: 5px; background: #eaa07c; border: none; border-radius: 3px; }
.usage .codex progressbar progress { background: #74d2bd; }
.usage progressbar.warning progress { background: #f0a35e; }
.usage progressbar.critical progress { background: #f85149; }
.usage button { background: #283131; color: #eef1e9; border: 1px solid #465451; border-radius: 8px; padding: 8px; box-shadow: none; text-shadow: none; }
.usage button:hover { background: #354341; }
"""


def main():
    import gi
    gi.require_version("Gtk", "3.0")
    gi.require_version("AyatanaAppIndicator3", "0.1")
    from gi.repository import Gtk, Gio, GLib, Gdk, AyatanaAppIndicator3 as AppIndicator

    class UsageApp(Gtk.Application):
        def __init__(self):
            super().__init__(application_id="local.claude_usage.Panel", flags=Gio.ApplicationFlags.FLAGS_NONE)
            port = int(os.environ.get("CLAUDE_USAGE_PORT", "8787"))
            if not 1024 <= port <= 65535:
                raise ValueError("CLAUDE_USAGE_PORT must be between 1024 and 65535")
            self.base = f"http://127.0.0.1:{port}"
            self.data, self.offline, self.busy = {}, True, False
            self.window = None

        def do_activate(self):
            if self.window:
                self.show_panel()
                return
            self.hold()
            css = Gtk.CssProvider()
            css.load_from_data(CSS)
            Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
            self.window = Gtk.ApplicationWindow(application=self, title="Claude & Codex Usage")
            self.window.get_style_context().add_class("usage")
            self.window.set_titlebar(Gtk.HeaderBar(title="Claude & Codex Usage", show_close_button=True))
            self.window.set_default_size(430, 640)
            self.window.set_resizable(False)
            self.window.set_position(Gtk.WindowPosition.CENTER)
            self.window.connect("delete-event", lambda window, event: window.hide_on_delete())
            self.window.connect("key-press-event", self.on_key)
            self.content = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin=24)
            self.window.add(self.content)
            icon = str(Path(__file__).with_name("usage-symbolic.svg"))
            self.indicator = AppIndicator.Indicator.new("claude-codex-usage", icon, AppIndicator.IndicatorCategory.APPLICATION_STATUS)
            self.indicator.set_title("Claude & Codex — brukt ukekvote")
            self.indicator.set_status(AppIndicator.IndicatorStatus.ACTIVE)
            self.render()
            if "--background" not in __import__("sys").argv:
                self.show_panel()
            self.refresh()
            self.timer = GLib.timeout_add_seconds(30, self.refresh)

        def on_key(self, _window, event):
            if event.keyval == Gdk.KEY_Escape:
                self.window.hide()
                return True
            return False

        def label(self, text, cls=None):
            label = Gtk.Label(label=text, xalign=0)
            if cls:
                label.get_style_context().add_class(cls)
            return label

        def show_panel(self, *_args):
            self.render()
            self.window.show_all()
            self.window.present()

        def open_dashboard(self, *_args):
            Gio.AppInfo.launch_default_for_uri(self.base, None)

        def render(self):
            cards = providers(self.data, self.offline)
            self.indicator.set_label("  ·  ".join(f'{"Claude" if p["id"] == "claude" else "Codex"} {percent(p["weekly"])}' for p in cards), "Claude 100%  ·  Codex 100%")
            if not hasattr(self, "menu"):
                self.menu = Gtk.Menu()
                def entry(text, callback=None):
                    item = Gtk.MenuItem(label=text)
                    if callback:
                        item.connect("activate", callback)
                    else:
                        item.set_sensitive(False)
                    self.menu.append(item)
                    return item
                entry("Åpne forbrukspanelet", self.show_panel)
                self.menu.append(Gtk.SeparatorMenuItem())
                self.menu_rows = [(entry(""), entry("")) for _ in cards]
                self.menu.append(Gtk.SeparatorMenuItem())
                entry("Åpne dashbordet i nettleseren ↗", self.open_dashboard)
                entry("Oppdater nå", lambda *_: self.refresh())
                entry("Avslutt indikator", lambda *_: self.quit())
                self.menu.show_all()
                self.indicator.set_menu(self.menu)
            for p, (summary, reset) in zip(cards, self.menu_rows):
                summary.set_label(f'{p["name"]}    Uke {percent(p["weekly"])}    ·    5 t {percent(p["five"])}')
                reset.set_label(remaining(p["weekly"]))
            for child in self.content.get_children():
                child.destroy()
            self.content.pack_start(self.label("DIN AI-OVERSIKT", "eyebrow"), False, False, 0)
            self.content.pack_start(self.label("Litt mer oversikt.", "heading"), False, False, 0)
            status = "Frakoblet · kontroller det lokale dashbordet" if self.offline else "● Tilkoblet det lokale dashbordet"
            self.content.pack_start(self.label(status, "muted"), False, False, 0)
            for p in cards:
                card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
                card.get_style_context().add_class("card")
                card.get_style_context().add_class(p["id"])
                card.pack_start(self.label(("✳  " if p["id"] == "claude" else "⌘  ") + p["name"], "name"), False, False, 0)
                for key, title in [("weekly", "Denne uken"), ("five", "5-timersvindu")]:
                    w = p[key]
                    row = Gtk.Box(spacing=12, margin_top=8)
                    row.pack_start(self.label(title, "muted"), True, True, 0)
                    row.pack_end(self.label(percent(w), "percent"), False, False, 0)
                    card.pack_start(row, False, False, 0)
                    progress = Gtk.ProgressBar(fraction=w["percent"] / 100 if w else 0)
                    progress.get_style_context().add_class(quota_tone(w["percent"] if w else 0))
                    card.pack_start(progress, False, False, 0)
                    card.pack_start(self.label(remaining(w), "muted"), False, False, 0)
                if p["weekly"] and not p["weekly"]["stale"] and p["pace"]:
                    projected = p["pace"].get("projectedEndPercentage")
                    if type(projected) in (float, int) and math.isfinite(projected):
                        card.pack_start(self.label(f"Estimert ved nullstilling: {projected:.0f} %", "insight"), False, False, 4)
                throughput = p["throughput"]
                if p["five"] and not p["five"]["stale"] and type(throughput) in (float, int) and math.isfinite(throughput):
                    card.pack_start(self.label(f"{throughput / 1000:.0f}k tokens/t · inntil siste 1 t, inkl. cache", "muted"), False, False, 0)
                self.content.pack_start(card, False, False, 0)
            buttons = Gtk.Box(spacing=8)
            for text, callback in [("Åpne dashbordet ↗", self.open_dashboard), ("Oppdater", lambda *_: self.refresh())]:
                button = Gtk.Button(label=text)
                button.connect("clicked", callback)
                buttons.pack_start(button, True, True, 0)
            self.content.pack_start(buttons, False, False, 4)
            self.content.pack_start(self.label("Brukt kvote · ~ betyr eldre måling · Esc skjuler panelet", "muted"), False, False, 0)
            self.content.show_all()

        def refresh(self):
            if self.busy:
                return True
            self.busy = True
            def fetch():
                result = None
                try:
                    result = read_limits(self.base)
                finally:
                    GLib.idle_add(self.received, result)
            threading.Thread(target=fetch, daemon=True).start()
            return True

        def received(self, result):
            self.busy = False
            self.offline = result is None
            if result is not None:
                self.data = result
            self.render()
            return False

    # Consume our background flag before GApplication parses arguments.
    import sys
    app = UsageApp()
    app.run([sys.argv[0]])


if __name__ == "__main__":
    main()
