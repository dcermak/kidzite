// Exercise the installed TimeLimitsManager methods with a mock clock and timerd.
// This does not start GNOME Shell or require a D-Bus connection.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const decoder = new TextDecoder();
const read = path => decoder.decode(GLib.file_get_contents(path)[1]);
const source = read(ARGV[0]);
const classStart = '}, class TimeLimitsManager extends GObject.Object {';
const start = source.indexOf(classStart);
const end = source.indexOf('\n});', start);
if (start < 0 || end < 0)
    throw new Error('Cannot locate TimeLimitsManager in the installed Shell');

const {HISTORY_THRESHOLD_SECONDS, USAGE_CHECKPOINT_SECONDS, TimeLimitsState, UserState,
    timeLimitsStateToString, userStateToString} = eval(`(() => {
    ${source.slice(source.indexOf('export const HISTORY_THRESHOLD_SECONDS'),
        source.indexOf('export const TimeLimitsManager')).replaceAll('export ', '')}
    return {HISTORY_THRESHOLD_SECONDS, USAGE_CHECKPOINT_SECONDS, TimeLimitsState, UserState,
        timeLimitsStateToString, userStateToString};
})()`);
const Manager = eval(`(class extends Object {${source.slice(start + classStart.length, end)}})`);
const noop = () => {};
const logError = e => { throw e; };
const equal = (actual, expected, message) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};

const timestamps = [1798044354, 1798045508, 1798046558, 1798046867, 1798047616,
    1798047751, 1798049708, 1798051639, 1798052365, 1798052389, 1798052911];
const history = timestamps.map((wallTimeSecs, i) => ({
    oldState: i % 2, newState: (i + 1) % 2, wallTimeSecs,
}));
const duration = 3553;
const oldStart = timestamps.at(-1);
const login = oldStart + 20 * 60;
const span = (startSecs, endSecs) => [startSecs, endSecs, 'login-session', ''];

function setup(path, {now = login, limit = 3780, reject = false, locked = false} = {}) {
    const file = Gio.File.new_for_path(path);
    const logind = {State: 'active', IdleHint: false, connectObject: noop, disconnectObject: noop};
    const loginManager = {preparingForSleep: false, connectObject: noop, disconnectObject: noop};
    let onLockChanged;
    const screenShield = {
        locked,
        connectObject: (name, callback) => {
            equal(name, 'locked-changed', 'screen shield signal');
            onLockChanged = callback;
        },
        disconnectObject: () => { onLockChanged = null; },
    };
    const calls = [];
    const records = new Map();
    let checkpoint;
    const manager = Object.assign(Object.create(Manager.prototype), {
        _historyFile: {
            get_path: () => path,
            load_contents: cancellable => file.load_contents(cancellable),
        },
        _screenShield: screenShield,
        _screenTimeLimitSettings: {get_boolean: () => false, get_uint: () => 0},
        _parentalControlsManager: {sessionLimitsEnabled: () => true},
        _timerChildProxy: {
            RecordUsageAsync: async spans => {
                calls.push('RecordUsage');
                if (reject)
                    throw new GLib.Error(Gio.DBusError, Gio.DBusError.FAILED, 'timerd unavailable');
                for (const recorded of spans)
                    records.set(JSON.stringify(recorded), recorded);
            },
            GetEstimatedTimesAsync: async () => {
                calls.push('GetEstimatedTimes');
                const used = [...records.values()].reduce((sum, [a, b]) => sum + b - a, 0);
                return [now, {'': [used >= limit, now, now + Math.max(0, limit - used), now + 86400]}];
            },
        },
        _state: TimeLimitsState.DISABLED, _latestUsageEndSecs: 0, _lastStateChangeTimeSecs: 0,
        _starting: false, _timerId: 0,
        _updateStateMachine: noop, _scheduleUpdateState: noop, _ensureInhibitor: noop,
        freeze_notify: noop, thaw_notify: noop, notify: noop, emit: noop,
        _clock: {
            getRealTimeSecs: () => now, getMonotonicTimeSecs: () => now - 100,
            timeChangeNotify: () => 1, sourceRemove: noop,
            timeoutAddSeconds: (priority, seconds, callback) => {
                equal(seconds, 30, 'checkpoint interval');
                checkpoint = callback;
                return 2;
            },
        },
        _loginManagerFactory: {new: () => loginManager},
        _loginUserFactory: {newAsync: async () => logind},
    });
    return {manager, calls, records, logind, loginManager, tick: value => { now = value; },
        setLocked: value => { screenShield.locked = value; return onLockChanged(); },
        checkpoint: () => checkpoint(), disk: () => JSON.parse(read(path))};
}

const dir = GLib.dir_make_tmp('kidzite-screen-time-XXXXXX');
const path = `${dir}/history.json`;
const seed = data => GLib.file_set_contents_full(path, new TextEncoder().encode(JSON.stringify(data)),
    GLib.FileSetContentsFlags.CONSISTENT, 0o600);
try {
    // Ben's original history has no trustworthy endpoint. Reuse its five
    // complete intervals, never its open edge, and start again at this login.
    seed(history);
    const stale = setup(path);
    await stale.manager._startStateMachine();
    equal(stale.calls, ['RecordUsage', 'GetEstimatedTimes'], 'replay precedes first estimate');
    equal([...stale.records.values()].length, 5, 'original complete intervals retained');
    equal(stale.manager._estimatedTimes[2], login + 3780 - duration, 'remaining time');
    equal(stale.disk().at(-1).wallTimeSecs, login, 'new login persisted immediately');
    stale.tick(login + 60);
    stale.logind.IdleHint = true;
    await stale.manager._updateUserState(true);
    equal([...stale.records.values()].at(-1), span(login, login + 60), 'no reboot gap billed');

    // Crash the old instance by dropping it without shutdown, then start a
    // new instance against the same file. No logind logout or reboot required.
    seed(history.slice(0, -1));
    const old = setup(path, {now: oldStart});
    await old.manager._startStateMachine();
    old.tick(oldStart + 60);
    old.checkpoint();
    old.tick(oldStart + 90);
    old.loginManager.preparingForSleep = true;
    old.checkpoint();
    equal(old.disk().at(-1).checkpointWallTimeSecs, oldStart + 60, 'suspend is not checkpointed');
    const recovered = setup(path, {limit: 3600});
    await recovered.manager._startStateMachine();
    equal([...recovered.records.values()].at(-1), span(oldStart, oldStart + 60), 'replay ends at checkpoint');
    equal(recovered.manager._state, TimeLimitsState.LIMIT_REACHED, 'genuinely exhausted quota stays locked');

    // Restart a second time without a checkpoint for the newest session.
    // Keep the older recovered span and never reconstruct the gap.
    const again = setup(path, {now: login + 90});
    await again.manager._startStateMachine();
    equal([...again.records.values()].at(-1), span(oldStart, oldStart + 60), 'no gap after second restart');

    seed([...history.slice(0, -1), {...history.at(-1), checkpointWallTimeSecs: login}]);
    const sameSecond = setup(path);
    await sameSecond.manager._startStateMachine();
    equal([...sameSecond.records.values()].at(-1), span(oldStart, login), 'same-second restart preserves usage');
    equal(sameSecond.disk().at(-1).wallTimeSecs, login, 'same-second restart starts a new interval');

    seed([...history.slice(0, -1), {...history.at(-1), checkpointWallTimeSecs: login + 1}]);
    const future = setup(path);
    await future.manager._startStateMachine();
    equal([...future.records.values()].length, 5, 'future checkpoints are ignored');

    // Locking is not the same as logind idling. Keep logind active and
    // non-idle throughout a lock period longer than the daily allowance.
    seed([]);
    const locked = setup(path, {limit: 60});
    await locked.manager._startStateMachine();
    locked.tick(login + 10);
    await locked.setLocked(true);
    equal(locked.logind.IdleHint, false, 'lock leaves logind idle hint unchanged');
    equal(locked.manager._userState, UserState.INACTIVE, 'a locked desktop is inactive');
    locked.tick(login + 90);
    locked.checkpoint();
    equal(locked.disk().at(-1), {oldState: 1, newState: 0, wallTimeSecs: login + 10},
        'the checkpoint does not advance while locked');
    await locked.manager._updateEstimatedTimes();
    equal(locked.manager._estimatedTimes[2], login + 90 + 50, 'waiting while locked uses no allowance');
    await locked.setLocked(false);
    locked.tick(login + 95);
    locked.logind.IdleHint = true;
    await locked.manager._updateUserState(true);
    equal([...locked.records.values()], [span(login, login + 10), span(login + 90, login + 95)],
        'only the unlocked spans are billed');

    seed([]);
    const lockedAtStart = setup(path, {locked: true});
    await lockedAtStart.manager._startStateMachine();
    equal(lockedAtStart.disk(), [], 'starting while locked does not open a usage interval');
    lockedAtStart.tick(login + 90);
    await lockedAtStart.setLocked(false);
    equal(lockedAtStart.disk().at(-1).wallTimeSecs, login + 90, 'the interval starts at unlock');

    // Timerd rejecting a record must not prevent the orderly closing edge
    // from reaching disk. The next Shell can retry the completed span.
    seed(history.slice(0, -1));
    const failing = setup(path, {reject: true});
    await failing.manager._startStateMachine();
    failing.tick(login + 20);
    await failing.manager.shutdown();
    equal(failing.disk().at(-1), {oldState: 1, newState: 0, wallTimeSecs: login + 20}, 'closed before D-Bus write');
    const retry = setup(path, {now: login + 100});
    await retry.manager._startStateMachine();
    equal([...retry.records.values()].at(-1), span(login, login + 20), 'retry preserved usage');
    print('GNOME screen-time recovery regression checks passed');
} finally {
    GLib.unlink(path);
    GLib.rmdir(dir);
}
