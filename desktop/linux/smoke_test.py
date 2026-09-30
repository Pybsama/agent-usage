"""Run under dbus-run-session -- xvfb-run -a; never uses the user's desktop."""
import os
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, Gdk, GLib, Gio
import usage_panel

original_run = Gtk.Application.run
errors = []

# This isolated bus has no desktop tray host. Provide the protocol handshake
# so AppIndicator does not enter its deprecated GtkStatusIcon fallback.
watcher_xml = """<node><interface name="org.kde.StatusNotifierWatcher">
<method name="RegisterStatusNotifierItem"><arg type="s" direction="in"/></method>
<method name="RegisterStatusNotifierHost"><arg type="s" direction="in"/></method>
<property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
<property name="RegisteredStatusNotifierItems" type="as" access="read"/>
<property name="ProtocolVersion" type="i" access="read"/>
</interface></node>"""


def acquired(connection, _name):
    def method(_connection, _sender, _path, _interface, _method, _params, invocation):
        invocation.return_value(None)
    def property_value(_connection, _sender, _path, _interface, name):
        return {"IsStatusNotifierHostRegistered": GLib.Variant("b", True),
                "RegisteredStatusNotifierItems": GLib.Variant("as", []),
                "ProtocolVersion": GLib.Variant("i", 0)}[name]
    connection.register_object("/StatusNotifierWatcher", Gio.DBusNodeInfo.new_for_xml(watcher_xml).interfaces[0], method, property_value, None)


watcher = Gio.bus_own_name(Gio.BusType.SESSION, "org.kde.StatusNotifierWatcher", Gio.BusNameOwnerFlags.NONE, acquired, None, None)


def run(app, argv):
    def screenshot():
        try:
            window = app.window.get_window()
            pixbuf = Gdk.pixbuf_get_from_window(window, 0, 0, window.get_width(), window.get_height())
            assert pixbuf, "No panel pixels captured"
            assert len(set(pixbuf.get_pixels())) > 16, "Window has not painted useful content"
            if os.environ.get("USAGE_COLOR_QA"):
                pixels = pixbuf.get_pixels()
                channels, stride = pixbuf.get_n_channels(), pixbuf.get_rowstride()
                colors = {tuple(pixels[y * stride + x * channels:y * stride + x * channels + 3])
                          for y in range(pixbuf.get_height()) for x in range(pixbuf.get_width())}
                for color in [(240, 163, 94), (248, 81, 73)]:
                    assert color in colors, f"Rendered warning bar color missing: {color}"
                print("PASS: dashboard orange/red are present in actual GTK pixels (including 84%)")
            pixbuf.savev(os.environ.get("USAGE_SCREENSHOT", "/tmp/claude-usage-panel.png"), "png", [], [])
            print("PASS: live data, both providers, browser button, close/reopen via tray, painted screenshot captured")
        except Exception as error:
            errors.append(str(error))
        finally:
            app.quit()
        return False

    def capture():
        try:
            assert app.window.get_visible(), "Panel is not visible"
            assert not app.busy, "HTTP request did not finish"
            assert not app.offline, "Local dashboard could not be read"
            assert "Claude" in app.indicator.get_label() and "Codex" in app.indicator.get_label()
            opened = []
            Gio.AppInfo.launch_default_for_uri = lambda uri, context: opened.append(uri)
            def descendants(widget):
                yield widget
                if isinstance(widget, Gtk.Container):
                    for child in widget.get_children():
                        yield from descendants(child)
            browser_button = next(w for w in descendants(app.window) if isinstance(w, Gtk.Button) and w.get_label() == "Åpne dashbordet ↗")
            browser_button.clicked()
            assert opened == [app.base], "Dashboard button did not open the correct localhost URL"
            app.window.emit("delete-event", Gdk.Event.new(Gdk.EventType.DELETE))
            assert not app.window.get_visible(), "Close should hide, not quit"
            app.indicator.get_menu().get_children()[0].activate()
            assert app.window.get_visible(), "Menu did not reopen the panel"
            if os.environ.get("USAGE_COLOR_QA"):
                # Only modifies this isolated client's in-memory synthetic data.
                windows = [app.data["snapshot"]["sevenDay"], app.data["snapshot"]["fiveHour"],
                           app.data["codex"], app.data["codexFiveHour"]]
                for window, value in zip(windows, [49, 50, 80, 84]):
                    window["usedPercentage"] = value
                app.render()
            # Let GTK paint the re-opened window before capturing its pixels.
            GLib.timeout_add(250, screenshot)
        except Exception as error:
            errors.append(str(error))
            app.quit()
        return False
    GLib.timeout_add_seconds(3, capture)
    return original_run(app, argv)


Gtk.Application.run = run
usage_panel.main()
if errors:
    raise SystemExit("; ".join(errors))
