// Run only through smoke-test.sh's isolated session, never via Shell.Eval.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Soup from 'gi://Soup?version=3.0';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Scripting from 'resource:///org/gnome/shell/ui/scripting.js';

export const METRICS = {};
let running;
export function init() {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
        run().then(() => global.context.terminate()).catch(error => {
            logError(error);
            Meta.exit(Meta.ExitCode.ERROR);
        });
        return GLib.SOURCE_REMOVE;
    });
}

export function run() { return running ??= check(); }

async function check() {
    await Scripting.sleep(2000);
    const ext = Main.extensionManager.lookup('usage-panel@claude-usage.local');
    if (!ext?.stateObj?._button)
        throw new Error(`Extension not enabled: ${ext?.state}, ${ext?.error}`);
    const panel = ext.stateObj;
    const testPort = GLib.getenv('DESKTOP_QA_PORT');
    if (testPort) {
        if (!/^\d+$/.test(testPort) || Number(testPort) < 1024 || Number(testPort) > 65535 || Number(testPort) === 8787)
            throw new Error('QA requires a spare synthetic-server port, never 8787');
        if (panel._settings.get_int('port') !== Number(testPort))
            throw new Error('Test port must be configured before extension startup');
    }
    if (!panel._label.text.includes('Claude') || !panel._label.text.includes('Codex'))
        throw new Error('Missing provider labels');
    if (panel._offline)
        throw new Error('Local dashboard data not loaded');
    Main.overview.hide();
    panel._button.menu.open();
    await Scripting.sleep(500);
    if (!panel._button.menu.isOpen)
        throw new Error('Menu did not open');
    const actor = panel._button.menu.actor;
    if (actor.width < 300 || actor.height < 300)
        throw new Error('Quota cards have not been allocated');
    const [x, y] = actor.get_transformed_position();
    const monitor = Main.layoutManager.primaryMonitor;
    if (x < monitor.x || y < monitor.y || x + actor.width > monitor.x + monitor.width || y + actor.height > monitor.y + monitor.height)
        throw new Error('Popup extends beyond the display');
    const file = Gio.File.new_for_path(GLib.getenv('USAGE_SCREENSHOT') ?? '/tmp/claude-usage-gnome.png');
    const stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
    print(`PASS: native GNOME popup ${Math.round(actor.width)} × ${Math.round(actor.height)}; ${panel._label.text}; screenshot saved`);
    if (testPort) {
        const session = new Soup.Session({timeout: 3});
        for (const [scenario, expected] of [
            ['fresh', ['42%', '11%', '18%', '7%']],
            ['stale', ['~42%', '~11%', '~18%', '~7%']],
            ['missing', ['—', '—', '—', '—']], ['expired', ['—', '—', '—', '—']],
            ['zero', ['0%', '0%', '0%', '0%']], ['high', ['95%', '95%', '95%', '95%']],
            ['offline', ['~95%', '~95%', '~95%', '~95%']], ['fresh', ['42%', '11%', '18%', '7%']],
        ]) {
            const request = Soup.Message.new('POST', `http://127.0.0.1:${testPort}/qa/scenario`);
            request.set_request_body_from_bytes('text/plain', new GLib.Bytes(new TextEncoder().encode(scenario)));
            await new Promise((resolve, reject) => session.send_and_read_async(request, GLib.PRIORITY_DEFAULT, null, (source, result) => {
                try { source.send_and_read_finish(result); resolve(); } catch (error) { reject(error); }
            }));
            if (request.status_code !== 200) throw new Error('Synthetic scenario update failed');
            panel._refresh();
            await Scripting.sleep(400);
            const expectedTitle = `Claude ${expected[0]}  ·  Codex ${expected[2]}`;
            const descendants = actor => [actor, ...actor.get_children().flatMap(descendants)];
            const actors = descendants(panel._button.menu.actor);
            const values = actors.filter(a => a.has_style_class_name?.('usage-percent')).map(a => a.text);
            const hasPace = actors.some(a => a.text?.startsWith('Estimert ved nullstilling:'));
            const expectPace = ['fresh', 'zero', 'high'].includes(scenario);
            if (JSON.stringify(values) !== JSON.stringify(expected) || hasPace !== expectPace)
                throw new Error(`${scenario}: unexpected popup ${JSON.stringify(values)}, pace=${hasPace}`);
            if (panel._label.text !== expectedTitle || panel._offline !== (scenario === 'offline'))
                throw new Error(`${scenario}: unexpected state ${panel._label.text}, offline=${panel._offline}`);
            print(`PASS: native ${scenario} state`);
        }
        session.abort();
        const percentages = [49, 50, 80, 84];
        let index = 0;
        for (const provider of panel._data.providers)
            for (const key of ['weekly', 'fiveHour']) provider[key].usedPercent = percentages[index++];
        panel._render();
        await Scripting.sleep(300);
        const descend = actor => [actor, ...actor.get_children().flatMap(descend)];
        const fills = descend(panel._button.menu.actor).filter(a => a.has_style_class_name?.('usage-fill'));
        const expectedColors = [[218, 146, 110], [240, 163, 94], [248, 81, 73], [248, 81, 73]];
        for (let i = 0; i < 4; i++) {
            const color = fills[i].get_theme_node().get_background_color();
            if (JSON.stringify([color.red, color.green, color.blue]) !== JSON.stringify(expectedColors[i]))
                throw new Error(`Wrong computed bar color at ${percentages[i]}%`);
        }
        const colorStream = Gio.File.new_for_path('/tmp/claude-usage-gnome-colors.png').replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        await new Shell.Screenshot().screenshot(false, colorStream);
        colorStream.close(null);
        print('PASS: computed GNOME bar colors at 49%, 50%, 80%, 84%; screenshot saved');
    }
    panel._button.menu.close();
    panel.disable();
    if (panel._timer || panel._button || panel._cancel)
        throw new Error('disable leaked resources');
    panel.enable();
    await Scripting.sleep(1500);
    if (panel._offline)
        throw new Error('Re-enable failed');
    print('PASS: disable and re-enable restore the native popup');
}
