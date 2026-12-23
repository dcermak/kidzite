import assert from 'node:assert/strict';
import {setImmediate} from 'node:timers/promises';
import {test} from 'node:test';
import {installTimeLimitsWorkaround} from '../system_files/usr/share/gnome-shell/extensions/kid-screen-time@kidzite/timeLimitsWorkaround.js';
import {USER_STATE_ACTIVE, USER_STATE_INACTIVE} from '../system_files/usr/share/gnome-shell/extensions/kid-screen-time@kidzite/kidLimitsCore.js';

// Model the Shell 51 methods that the wrappers call, including the synchronous
// _updateState() reentry after the asynchronous timer-daemon reply.
class Manager {
    parentalControlsSessionLimitsEnabled = true;
    _loginUser = {};
    _userState = USER_STATE_INACTIVE;
    logindState = USER_STATE_INACTIVE;
    _estimatedTimes = [false, 0, 100, 1000];
    now = 100;
    reply = Promise.resolve([false, 0, 200, 1000]);
    checks = [];
    requests = 0;

    getCurrentTime() { return this.now; }
    _calculateUserStateFromLogind() { return this.logindState; }

    async _updateEstimatedTimes() {
        this.requests++;
        this._estimatedTimes = await this.reply;
        this._updateState();
    }

    _updateState() {
        this.checks.push({
            userState: this._userState,
            locked: this.parentalControlsSessionLimitsEnabled &&
                this._estimatedTimes[2] <= this.now && this.now < this._estimatedTimes[3],
        });
    }

    async _updateUserState(storeUpdates) {
        this._userState = this._calculateUserStateFromLogind();
        this._updateState();
        return storeUpdates;
    }
}

function install(t) {
    const manager = new Manager();
    t.after(installTimeLimitsWorkaround(manager));
    return manager;
}

test('idle timer waits for fresh estimates and coalesces repeated checks', async t => {
    const manager = install(t);
    const {promise, resolve} = Promise.withResolvers();
    manager.reply = promise;
    assert.equal(manager._updateState(), undefined);
    manager._updateState();
    assert.deepEqual(manager.checks, []);
    await setImmediate();
    assert.equal(manager.requests, 1);

    resolve([false, 0, 200, 1000]);
    await setImmediate();
    assert.deepEqual(manager.checks, [{userState: USER_STATE_INACTIVE, locked: false}]);
});

test('idle recheck passes a fresh bedtime or exhausted allowance to Shell', async t => {
    const manager = install(t);
    manager.reply = Promise.resolve([true, 0, 100, 1000]);
    manager._updateState();
    await setImmediate();
    assert.equal(manager.requests, 1);
    assert.deepEqual(manager.checks, [{userState: USER_STATE_INACTIVE, locked: true}]);
});

test('a reply with an already elapsed prediction does not loop', async t => {
    const manager = install(t);
    manager.reply = Promise.resolve([false, 0, 100, 1000]);
    manager._updateState();
    await setImmediate();
    assert.equal(manager.requests, 1);
    assert.deepEqual(manager.checks, [{userState: USER_STATE_INACTIVE, locked: true}]);
});

test('idle refresh failure falls back to the original limit check', async t => {
    const manager = install(t);
    const warn = t.mock.method(console, 'warn', () => {});
    const {promise, reject} = Promise.withResolvers();
    manager.reply = promise;
    manager._updateState();
    await setImmediate();
    reject(new Error('timer daemon unavailable'));
    await setImmediate();
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(manager.checks, [{userState: USER_STATE_INACTIVE, locked: true}]);
});

test('a failed idle recheck does not update a stopped state machine', async t => {
    const manager = install(t);
    t.mock.method(console, 'warn', () => {});
    const {promise, reject} = Promise.withResolvers();
    manager.reply = promise;
    manager._updateState();
    await setImmediate();
    manager._loginUser = null;
    reject(new Error('timer daemon unavailable'));
    await setImmediate();
    assert.deepEqual(manager.checks, []);
});

test('activation waits for refreshed estimates and shares an in-flight idle refresh', async t => {
    const manager = install(t);
    const {promise, resolve} = Promise.withResolvers();
    manager.reply = promise;
    manager._updateState();
    manager.logindState = USER_STATE_ACTIVE;
    const transition = manager._updateUserState(true);
    assert.equal(manager._userState, USER_STATE_INACTIVE);
    await setImmediate();
    assert.equal(manager.requests, 1);

    resolve([false, 0, 200, 1000]);
    assert.equal(await transition, true);
    assert.deepEqual(manager.checks, [
        {userState: USER_STATE_INACTIVE, locked: false},
        {userState: USER_STATE_ACTIVE, locked: false},
    ]);
});

test('the extension leaves startup estimates to history recovery', async t => {
    const manager = install(t);
    manager._starting = true;
    manager._updateState();
    manager.logindState = USER_STATE_ACTIVE;
    await manager._updateUserState(false);
    assert.equal(manager._userState, USER_STATE_ACTIVE);
    assert.equal(manager.requests, 0);
});

test('activation after suspend refreshes without an in-flight idle check', async t => {
    const manager = install(t);
    manager.logindState = USER_STATE_ACTIVE;
    await manager._updateUserState(true);
    assert.equal(manager.requests, 1);
    assert.equal(manager.checks.at(-1).locked, false);
});

test('active use, confirmed limits, a new policy window, and disabled limits stay native', async t => {
    const manager = install(t);
    manager._userState = USER_STATE_ACTIVE;
    manager._updateState();
    manager._userState = USER_STATE_INACTIVE;
    manager._estimatedTimes = [true, 0, 100, 1000];
    manager._updateState();
    manager._estimatedTimes = [false, 0, 100, 100];
    manager._updateState();
    manager._estimatedTimes = [false, 0, 100, 1000];
    manager.parentalControlsSessionLimitsEnabled = false;
    manager._updateState();
    await setImmediate();
    assert.equal(manager.requests, 0);
    assert.deepEqual(manager.checks.map(check => check.locked), [true, true, false, false]);
});

test('removing the workaround restores own and inherited methods', () => {
    const manager = new Manager();
    const originalUpdateState = manager._updateState;
    manager._updateUserState = manager._updateUserState.bind(manager);
    const originalUpdateUserState = manager._updateUserState;
    const restore = installTimeLimitsWorkaround(manager);
    assert.notEqual(manager._updateState, originalUpdateState);
    assert.notEqual(manager._updateUserState, originalUpdateUserState);
    restore();
    assert.equal(manager._updateState, originalUpdateState);
    assert.equal(manager._updateUserState, originalUpdateUserState);
    assert.equal(Object.hasOwn(manager, '_updateState'), false);
    assert.equal(Object.hasOwn(manager, '_updateUserState'), true);
});
