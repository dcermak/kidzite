// Exercise the patched manager without starting Shell or connecting to D-Bus.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

const decoder = new TextDecoder();
const read = path => decoder.decode(GLib.file_get_contents(path)[1]);
const source = read(ARGV[0]);
const start = source.indexOf('export const HISTORY_THRESHOLD_SECONDS');
const end = source.indexOf('class TimeLimitsManager extends GObject.Object {', start);
const close = source.indexOf('\n});', end);
if (start < 0 || end < 0 || close < 0)
    throw new Error('Cannot locate TimeLimitsManager in the installed Shell');

const dir = GLib.dir_make_tmp('kidzite-screen-time-XXXXXX');
const global = {userdatadir: dir};
const _ = text => text;
const logError = e => { throw e; };
const historyFile = Gio.File.new_for_path(`${dir}/session-active-history.json`);
const usageFile = Gio.File.new_for_path(`${dir}/session-unrecorded-usage.json`);
const noop = () => {};
const flush = () => new Promise(resolve => {
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    });
});
const equal = (actual, expected, message) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

try {
    const {TimeLimitsManager, UserState} = eval(`(() => {
        ${source.slice(start, close + '\n});'.length).replace(/^export /gm, '')}
        return {TimeLimitsManager, UserState};
    })()`);
    const firstLogin = Date.parse('2026-12-24T23:50:00Z') / 1000;
    const midnight = firstLogin + 600;
    const secondLogin = midnight + 9 * 3600;
    const quota = 3600;
    const span = (startSecs, endSecs) => [startSecs, endSecs, 'login-session', ''];

    function setup(now, {hang = false} = {}) {
        const timers = new Map();
        const shieldSignals = new Map();
        const logind = {State: 'active', IdleHint: false, connectObject: noop, disconnectObject: noop};
        const loginManager = {preparingForSleep: false, connectObject: noop, disconnectObject: noop,
            inhibit: async () => ({close: noop})};
        const shield = {
            active: true,
            locked: false,
            connectObject: (active, onActive, locked, onLocked) => {
                shieldSignals.set(active, onActive);
                shieldSignals.set(locked, onLocked);
            },
            disconnectObject: () => shieldSignals.clear(),
        };
        let nextId = 0;
        let attempts = 0;
        const records = [];
        const manager = new TimeLimitsManager(historyFile, {
            getRealTimeSecs: () => now,
            getMonotonicTimeSecs: () => now - firstLogin,
            timeChangeNotify: () => ++nextId,
            sourceRemove: id => timers.delete(id),
            timeoutAddSeconds: (priority, seconds, callback) => {
                timers.set(++nextId, {at: now + seconds, callback});
                return nextId;
            },
        }, {new: () => loginManager}, {newAsync: async () => logind},
        {new: () => ({get_boolean: () => false, get_uint: () => 0, connectObject: noop})},
        {new: () => ({sessionLimitsEnabled: () => true, connectObject: noop})},
        {new: () => ({
            connectSignal: noop,
            RecordUsageAsync: async rows => {
                attempts++;
                if (hang)
                    await new Promise(() => {});
                records.push(...rows);
            },
            GetEstimatedTimesAsync: async () => {
                const used = records.reduce((sum, [a, b]) => sum + Math.max(0, b - Math.max(a, midnight)), 0);
                return [now, {'': [used >= quota, now, now + Math.max(0, quota - used), midnight + 86400]}];
            },
        })}, usageFile, {new: () => shield});

        return {manager, records, get attempts() { return attempts; },
            setShieldActive: async active => {
                shield.active = active;
                shieldSignals.get('active-changed')();
                await flush();
            },
            advanceTo: async target => {
                for (;;) {
                    const due = [...timers].filter(([, timer]) => timer.at <= target)
                        .sort(([, a], [, b]) => a.at - b.at)[0];
                    if (!due)
                        break;
                    const [id, {at, callback}] = due;
                    now = at;
                    timers.delete(id);
                    callback();
                    await flush();
                }
                now = target;
            },
        };
    }

    // Simulate a power cut after midnight while the first checkpoint is pending.
    const old = setup(firstLogin, {hang: true});
    await flush();
    await old.setShieldActive(false);
    await old.advanceTo(midnight + 300);
    equal(old.attempts, 1, 'checkpoint request is still in flight');
    equal(JSON.parse(read(historyFile.get_path())).at(-1).newState, UserState.ACTIVE,
        'the interrupted history has an open interval');
    equal(JSON.parse(read(usageFile.get_path())), [{startSecs: firstLogin, endSecs: midnight + 300}],
        'local usage checkpoint advances while timerd is busy');

    // Restart without shutting down the old instance. The shield is shown but
    // logind still reports activity. Only the checkpointed interval is billed.
    const boot = setup(secondLogin);
    await flush();
    equal(boot.records, [span(firstLogin, midnight + 300)], 'no reboot gap billed');
    equal(boot.manager.dailyLimitTime, 0, 'a visible shield is inactive at startup');
    await boot.setShieldActive(false);
    equal(boot.manager.dailyLimitTime, secondLogin + quota - 300,
        'only the post-midnight portion counts against the new day');
    await boot.advanceTo(secondLogin + 60);
    await boot.setShieldActive(true);
    await boot.advanceTo(secondLogin + 2 * quota);
    equal(boot.records, [span(firstLogin, midnight + 300), span(secondLogin, secondLogin + 60)],
        'time spent behind the shield does not count');
    equal(boot.manager.shouldLockSession, false, 'waiting behind the shield does not exhaust the quota');
    await boot.manager.shutdown();
    print('GNOME screen-time regression checks passed');
} finally {
    GLib.unlink(historyFile.get_path());
    GLib.unlink(usageFile.get_path());
    GLib.rmdir(dir);
}
