import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class UsagePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage({title: 'Claude & Codex'});
        const group = new Adw.PreferencesGroup({title: 'Lokalt dashbord', description: 'Panelet leser kun fra 127.0.0.1. Start claude-usage før du bruker panelet.'});
        const row = new Adw.ActionRow({title: 'Port', subtitle: 'Standard: 8787'});
        const spin = new Gtk.SpinButton({adjustment: new Gtk.Adjustment({lower: 1024, upper: 65535, step_increment: 1}), valign: Gtk.Align.CENTER, numeric: true});
        settings.bind('port', spin, 'value', Gio.SettingsBindFlags.DEFAULT);
        row.add_suffix(spin);
        row.activatable_widget = spin;
        group.add(row);
        page.add(group);
        window.add(page);
        window._usageSettings = settings;
    }
}
