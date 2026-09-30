import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {windowState, duration, fromLimits, quotaColor} from './model.js';

function label(text, style = '') {
    return new St.Label({text, style_class: style, y_align: Clutter.ActorAlign.CENTER});
}

export default class UsagePanel extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._legacy = false;
        this._session = new Soup.Session({timeout: 8});
        this._button = new PanelMenu.Button(0.0, 'Claude Code og Codex — brukt ukekvote');
        this._label = label('Claude —  ·  Codex —', 'usage-panel-label');
        this._button.add_child(this._label);
        Main.panel.addToStatusArea(this.uuid, this._button);
        this._settingsId = this._settings.connect('changed::port', () => {
            this._data = null;
            this._legacy = false;
            this._cancel?.cancel();
            this._cancel = null;
            this._refresh();
        });
        this._button.menu.connect('open-state-changed', (_menu, open) => {
            if (open) { this._render(); this._refresh(); }
        });
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._offline = true;
        this._render();
        this._refresh();
    }

    _base() { return `http://127.0.0.1:${this._settings.get_int('port')}`; }

    _refresh() {
        if (this._cancel || !this._button) return;
        const cancel = new Gio.Cancellable();
        this._cancel = cancel;
        const legacy = this._legacy;
        const message = Soup.Message.new('GET', `${this._base()}/api/${legacy ? 'limits' : 'desktop'}`);
        message.set_flags(Soup.MessageFlags.NO_REDIRECT);
        this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancel, (session, result) => {
            try {
                const bytes = session.send_and_read_finish(result);
                if (cancel.is_cancelled() || !this._button) return;
                if (message.status_code === 404 && !legacy) {
                    this._legacy = true;
                    this._cancel = null;
                    this._refresh();
                    return;
                }
                if (message.status_code !== 200) throw new Error(`HTTP ${message.status_code}`);
                if (bytes.get_size() > 1048576) throw new Error('Response too large');
                const raw = JSON.parse(new TextDecoder().decode(bytes.get_data()));
                const data = legacy ? fromLimits(raw) : raw;
                if (data.version !== 1 || !Array.isArray(data.providers) || data.providers.length !== 2)
                    throw new Error('Unsupported dashboard response');
                this._data = data;
                this._offline = false;
            } catch (_error) {
                if (cancel.is_cancelled() || !this._button) return;
                this._offline = true;
            } finally {
                if (this._cancel === cancel) {
                    this._cancel = null;
                    if (this._button) this._render();
                }
            }
        });
    }

    _render() {
        const providers = this._data?.providers ?? [
            {id: 'claude', name: 'Claude Code'}, {id: 'codex', name: 'Codex'},
        ];
        this._label.text = providers.map(p => `${p.id === 'claude' ? 'Claude' : 'Codex'} ${windowState(p.weekly, this._offline).text}`).join('  ·  ');
        const freshWeekly = providers.map(p => windowState(p.weekly, this._offline)).filter(s => !s.missing && !s.stale);
        const warning = quotaColor(Math.max(0, ...freshWeekly.map(s => s.percent)));
        this._label.set_style(warning ? `color: ${warning};` : '');
        const menu = this._button.menu;
        menu.removeAll();
        const title = new PopupMenu.PopupMenuItem('Din AI-oversikt', {reactive: false, can_focus: false});
        title.set_style_class_name('usage-static');
        title.label.add_style_class_name('usage-heading');
        menu.addMenuItem(title);
        for (const p of providers) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            // Informational content is not a disabled action. Inherit the menu's
            // foreground rather than the theme's insensitive-menu-item colour.
            item.set_style_class_name('usage-static');
            const card = new St.BoxLayout({vertical: true, x_expand: true, style_class: `usage-card usage-${p.id}`});
            card.add_child(label(`${p.id === 'claude' ? '✳' : '⌘'}  ${p.name}`, 'usage-name'));
            for (const [key, name] of [['weekly', 'Denne uken'], ['fiveHour', '5-timersvindu']]) {
                const w = p[key], state = windowState(w, this._offline);
                const row = new St.BoxLayout({style_class: 'usage-row'});
                const caption = label(name, 'usage-muted');
                caption.x_expand = true;
                row.add_child(caption);
                row.add_child(label(state.text, 'usage-percent'));
                card.add_child(row);
                const track = new St.BoxLayout({style_class: 'usage-track'});
                const fill = new St.Widget({style_class: 'usage-fill'});
                const color = quotaColor(state.percent);
                if (color) fill.set_style(`background-color: ${color};`);
                track.add_child(fill);
                track.connect('notify::width', () => { fill.width = track.width * state.percent / 100; });
                card.add_child(track);
                const text = state.missing ? 'Venter på ny måling' : `Nullstilles om ${duration(Date.parse(w.resetsAt) - Date.now())}${state.stale ? ' · eldre måling' : ''}`;
                card.add_child(label(text, 'usage-meta'));
            }
            if (p.pace && !windowState(p.weekly, this._offline).stale) {
                if (p.pace.projectedPercent !== null)
                    card.add_child(label(`Estimert ved nullstilling: ${Math.round(p.pace.projectedPercent)} %`, 'usage-insight'));
                if (p.tokensPerHour !== null && !windowState(p.fiveHour, this._offline).stale)
                    card.add_child(label(`${new Intl.NumberFormat('nb', {notation: 'compact', maximumFractionDigits: 1}).format(p.tokensPerHour)} tokens/t · inntil siste 1 t, inkl. cache`, 'usage-meta'));
            }
            item.add_child(card);
            menu.addMenuItem(item);
        }
        const status = this._offline ? 'Frakoblet · kontroller det lokale dashbordet' : 'Brukt kvote · ~ betyr eldre måling';
        const statusItem = new PopupMenu.PopupMenuItem(status, {reactive: false, can_focus: false});
        statusItem.set_style_class_name('usage-static usage-status');
        menu.addMenuItem(statusItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Åpne dashbordet ↗', () => Gio.AppInfo.launch_default_for_uri(this._base(), null));
        menu.addAction('Oppdater nå', () => this._refresh());
        menu.addAction('Innstillinger', () => this.openPreferences());
    }

    disable() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = null;
        this._cancel?.cancel();
        this._cancel = null;
        this._session?.abort();
        this._session = null;
        this._settings?.disconnect(this._settingsId);
        this._settings = null;
        this._button?.destroy();
        this._button = null;
        this._label = null;
        this._data = null;
    }
}
