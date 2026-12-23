// Unit tests for kidLimitsCore.js — run with `node tests/kidLimitsCore.test.js`
// (the assertion module is the only Node dependency). Part of `just lint`/CI.

import assert from 'node:assert/strict';
import * as Core from '../system_files/usr/share/gnome-shell/extensions/kid-screen-time@kidzite/kidLimitsCore.js';

let passed = 0;

/**
 * Run one test, counting it as passed or failing loudly.
 *
 * @param {string} name - the test name
 * @param {Function} fn - the test function
 */
function test(name, fn) {
    try {
        fn();
        passed += 1;
    } catch (error) {
        console.error(`FAIL: ${name}`);
        throw error;
    }
}

// Identity translators for the tests. The ngettext stub picks the plural
// form like real translators do for English.
const gettext = string => string;
const ngettext = (singular, plural, n) => n === 1 ? singular : plural;

// ---------------------------------------------------------------- parseHHMM

test('parseHHMM accepts valid times', () => {
    assert.equal(Core.parseHHMM('00:00'), 0);
    assert.equal(Core.parseHHMM('15:00'), 900);
    assert.equal(Core.parseHHMM('9:30'), 570);
    assert.equal(Core.parseHHMM('20:05'), 1205);
    assert.equal(Core.parseHHMM('23:59'), 1439);
    assert.equal(Core.parseHHMM('24:00'), 1440);
});

test('parseHHMM rejects invalid times', () => {
    assert.equal(Core.parseHHMM('24:01'), null);
    assert.equal(Core.parseHHMM('25:00'), null);
    assert.equal(Core.parseHHMM('15:60'), null);
    assert.equal(Core.parseHHMM('15'), null);
    assert.equal(Core.parseHHMM(''), null);
    assert.equal(Core.parseHHMM('abc'), null);
    assert.equal(Core.parseHHMM('15:00:00'), null);
    assert.equal(Core.parseHHMM('-1:00'), null);
    assert.equal(Core.parseHHMM(900), null);
    assert.equal(Core.parseHHMM(null), null);
});

// ---------------------------------------------------------------- formatHHMM

test('formatHHMM formats minutes since midnight', () => {
    assert.equal(Core.formatHHMM(0), '00:00');
    assert.equal(Core.formatHHMM(570), '09:30');
    assert.equal(Core.formatHHMM(900), '15:00');
    assert.equal(Core.formatHHMM(1440), '24:00');
});

// ------------------------------------------------------------ validatePolicy

const validPolicy = {
    days: {
        mon: {from: '15:00', until: '20:00', minutes: 120},
        tue: {from: '15:00', until: '20:00', minutes: 120},
        wed: {from: '15:00', until: '20:00', minutes: 120},
        thu: {from: '15:00', until: '20:00', minutes: 120},
        fri: {from: '15:00', until: '20:00', minutes: 120},
        sat: {from: '10:00', until: '20:00', minutes: 180},
        sun: {from: '10:00', until: '20:00', minutes: 180},
    },
    extra: null,
};

/**
 * Deep-copy the valid policy and apply overrides on top.
 *
 * @param {object} overrides - properties to merge into the copy
 * @returns {object} the modified policy
 */
function policyWith(overrides) {
    const policy = JSON.parse(JSON.stringify(validPolicy));
    return {...policy, ...overrides};
}

test('validatePolicy accepts the spec example', () => {
    const withExtra = policyWith({
        extra: {date: '2026-12-20', minutes: 30},
    });
    const policy = Core.validatePolicy(withExtra);

    assert.notEqual(policy, null);
    assert.equal(policy.days.mon.start, 900);
    assert.equal(policy.days.mon.end, 1200);
    assert.equal(policy.days.mon.minutes, 120);
    assert.equal(policy.days.sat.minutes, 180);
    assert.deepEqual(policy.extra, {date: '2026-12-20', minutes: 30});
});

test('validatePolicy accepts a policy without extra', () => {
    const policy = Core.validatePolicy(validPolicy);
    assert.notEqual(policy, null);
    assert.equal(policy.extra, null);
});

test('validatePolicy accepts 00:00–24:00 (no allowed-hours limit)', () => {
    const days = Object.fromEntries(Object.entries(validPolicy.days).map(
        ([key, day]) => [key, {...day, from: '00:00', until: '24:00'}]));
    const policy = Core.validatePolicy(policyWith({days}));
    assert.notEqual(policy, null);
    assert.equal(policy.days.mon.start, 0);
    assert.equal(policy.days.mon.end, 1440);
});

test('validatePolicy accepts minutes=1440 (no daily limit)', () => {
    const days = Object.fromEntries(Object.entries(validPolicy.days).map(
        ([key, day]) => [key, {...day, minutes: 1440}]));
    const policy = Core.validatePolicy(policyWith({days}));
    assert.notEqual(policy, null);
});

test('validatePolicy rejects a missing day', () => {
    const days = {...validPolicy.days};
    delete days.wed;
    assert.equal(Core.validatePolicy(policyWith({days})), null);
});

test('validatePolicy rejects an unknown day key', () => {
    const days = {...validPolicy.days, xxx: validPolicy.days.mon};
    assert.equal(Core.validatePolicy(policyWith({days})), null);
});

test('validatePolicy rejects until before from', () => {
    const days = {
        ...validPolicy.days,
        mon: {from: '20:00', until: '15:00', minutes: 120},
    };
    assert.equal(Core.validatePolicy(policyWith({days})), null);
});

test('validatePolicy rejects from equal to until', () => {
    const days = {
        ...validPolicy.days,
        mon: {from: '15:00', until: '15:00', minutes: 120},
    };
    assert.equal(Core.validatePolicy(policyWith({days})), null);
});

test('validatePolicy rejects minutes out of range', () => {
    for (const minutes of [0, 1441, -1, 1.5, '120', null]) {
        const days = {...validPolicy.days, mon: {...validPolicy.days.mon, minutes}};
        assert.equal(Core.validatePolicy(policyWith({days})), null, `${minutes}`);
    }
});

test('validatePolicy rejects invalid times in days', () => {
    for (const until of ['24:01', 'abc', 1200]) {
        const days = {...validPolicy.days, mon: {...validPolicy.days.mon, until}};
        assert.equal(Core.validatePolicy(policyWith({days})), null, `${until}`);
    }
});

test('validatePolicy rejects extra over 720 minutes', () => {
    const extra = {date: '2026-12-20', minutes: 721};
    assert.equal(Core.validatePolicy(policyWith({extra})), null);
});

test('validatePolicy rejects negative extra minutes', () => {
    const extra = {date: '2026-12-20', minutes: -1};
    assert.equal(Core.validatePolicy(policyWith({extra})), null);
});

test('validatePolicy rejects extra with a non-real date', () => {
    for (const date of ['2026-02-30', '2026-13-01', '2026-1-01', 'not-a-date', 123]) {
        const extra = {date, minutes: 30};
        assert.equal(Core.validatePolicy(policyWith({extra})), null, `${date}`);
    }
});

test('validatePolicy rejects unknown top-level keys', () => {
    assert.equal(Core.validatePolicy({...validPolicy, evil: {}}), null);
});

test('validatePolicy rejects a missing days object', () => {
    assert.equal(Core.validatePolicy({extra: null}), null);
    assert.equal(Core.validatePolicy({}), null);
});

test('validatePolicy rejects non-object input', () => {
    for (const raw of [null, [], 'policy', 42, true, undefined])
        assert.equal(Core.validatePolicy(raw), null, `${raw}`);
});

test('validatePolicy rejects day objects with unknown keys', () => {
    const days = {
        ...validPolicy.days,
        mon: {...validPolicy.days.mon, hourly: 1},
    };
    assert.equal(Core.validatePolicy(policyWith({days})), null);
});

// ------------------------------------------------------------- parseStateFile

test('parseStateFile parses valid JSON', () => {
    const policy = Core.parseStateFile(JSON.stringify(validPolicy));
    assert.notEqual(policy, null);
    assert.equal(policy.days.sun.minutes, 180);
});

test('parseStateFile rejects invalid JSON', () => {
    assert.equal(Core.parseStateFile('{not json'), null);
    assert.equal(Core.parseStateFile(''), null);
});

// ---------------------------------------------------------------- computeToday

test('computeToday picks the weekday (2026-12-20 is a Sunday)', () => {
    const policy = Core.validatePolicy(validPolicy);
    const today = Core.computeToday(policy, new Date(2026, 11, 20));

    assert.equal(today.day, 'sun');
    assert.equal(today.start, 600);
    assert.equal(today.end, 1200);
    assert.equal(today.minutes, 180);
});

test('computeToday picks the weekday (2026-12-24 is a Thursday)', () => {
    const policy = Core.validatePolicy(validPolicy);
    const today = Core.computeToday(policy, new Date(2026, 11, 24));

    assert.equal(today.day, 'thu');
    assert.equal(today.minutes, 120);
});

test('computeToday adds extra time on the exact date', () => {
    const policy = Core.validatePolicy(policyWith({
        extra: {date: '2026-12-18', minutes: 30},
    }));

    const friday = Core.computeToday(policy, new Date(2026, 11, 18));
    assert.equal(friday.day, 'fri');
    assert.equal(friday.minutes, 150);

    // The extra time is ignored on any other date
    const saturday = Core.computeToday(policy, new Date(2026, 11, 19));
    assert.equal(saturday.day, 'sat');
    assert.equal(saturday.minutes, 180);
});

test('computeToday caps minutes at 1440', () => {
    const days = Object.fromEntries(Object.entries(validPolicy.days).map(
        ([key, day]) => [key, {...day, minutes: 1440}]));
    const policy = Core.validatePolicy(policyWith({
        days,
        extra: {date: '2026-12-18', minutes: 240},
    }));

    const friday = Core.computeToday(policy, new Date(2026, 11, 18));
    assert.equal(friday.minutes, 1440);
});

test('computeToday returns null without a policy', () => {
    assert.equal(Core.computeToday(null, new Date()), null);
});

// ------------------------------------------- shouldRefreshEstimatesOnActivation

test('shouldRefreshEstimatesOnActivation fires only when becoming active with limits on', () => {
    const active = Core.USER_STATE_ACTIVE;
    const inactive = Core.USER_STATE_INACTIVE;

    assert.equal(Core.shouldRefreshEstimatesOnActivation({
        parentalControlsEnabled: true,
        currentUserState: inactive,
        newUserState: active,
    }), true);
    assert.equal(Core.shouldRefreshEstimatesOnActivation({
        parentalControlsEnabled: false,
        currentUserState: inactive,
        newUserState: active,
    }), false);
    assert.equal(Core.shouldRefreshEstimatesOnActivation({
        parentalControlsEnabled: true,
        currentUserState: active,
        newUserState: active,
    }), false);
    assert.equal(Core.shouldRefreshEstimatesOnActivation({
        parentalControlsEnabled: true,
        currentUserState: inactive,
        newUserState: inactive,
    }), false);
    assert.equal(Core.shouldRefreshEstimatesOnActivation({
        parentalControlsEnabled: true,
        currentUserState: undefined,
        newUserState: active,
    }), false);
});

// -------------------------------------------------------------------- menuRows

test('menuRows shows hours and minutes', () => {
    const policy = Core.validatePolicy(validPolicy);
    const rows = Core.menuRows(policy, new Date(2026, 11, 20), gettext, ngettext);

    assert.deepEqual(rows, [
        {label: 'Allowed hours', value: '10:00–20:00'},
        {label: 'Daily limit', value: '180 minutes'},
    ]);
});

test('menuRows shows "All day" for 00:00–24:00', () => {
    const days = Object.fromEntries(Object.entries(validPolicy.days).map(
        ([key, day]) => [key, {...day, from: '00:00', until: '24:00'}]));
    const policy = Core.validatePolicy(policyWith({days}));
    const rows = Core.menuRows(policy, new Date(2026, 11, 20), gettext, ngettext);

    assert.equal(rows[0].value, 'All day');
});

test('menuRows shows "No daily limit" for 1440 minutes', () => {
    const days = Object.fromEntries(Object.entries(validPolicy.days).map(
        ([key, day]) => [key, {...day, minutes: 1440}]));
    const policy = Core.validatePolicy(policyWith({days}));
    const rows = Core.menuRows(policy, new Date(2026, 11, 20), gettext, ngettext);

    assert.equal(rows[1].value, 'No daily limit');
});

test('menuRows shows up to 720 extra minutes on its date', () => {
    const policy = Core.validatePolicy(policyWith({
        extra: {date: '2026-12-18', minutes: 720},
    }));
    const rows = Core.menuRows(policy, new Date(2026, 11, 18), gettext, ngettext);

    assert.equal(rows.length, 3);
    assert.deepEqual(rows[1], {label: 'Daily limit', value: '840 minutes'});
    assert.deepEqual(rows[2], {label: 'Includes extra time', value: '720 minutes'});
});

test('menuRows returns null without a policy', () => {
    assert.equal(Core.menuRows(null, new Date(), gettext, ngettext), null);
});

// -------------------------------------------------------------- formatRemaining

test('formatRemaining formats minutes and hours', () => {
    assert.equal(
        Core.formatRemaining(30, gettext, ngettext),
        'Less than a minute left');
    assert.equal(
        Core.formatRemaining(60, gettext, ngettext), '1 minute left');
    assert.equal(
        Core.formatRemaining(17 * 60 + 30, gettext, ngettext),
        '17 minutes left');
    assert.equal(
        Core.formatRemaining(60 * 60, gettext, ngettext), '1:00 left');
    assert.equal(
        Core.formatRemaining(120 * 60, gettext, ngettext), '2:00 left');
    assert.equal(
        Core.formatRemaining(83 * 60, gettext, ngettext), '1:23 left');
    assert.equal(
        Core.formatRemaining(72 * 60, gettext, ngettext), '1:12 left');
});

test('formatRemaining shows Locked at zero or unknown', () => {
    assert.equal(Core.formatRemaining(0, gettext, ngettext), 'Locked');
    assert.equal(Core.formatRemaining(-1, gettext, ngettext), 'Locked');
    assert.equal(Core.formatRemaining(null, gettext, ngettext), 'Locked');
    assert.equal(Core.formatRemaining(NaN, gettext, ngettext), 'Locked');
});

// -------------------------------------------------------------- checkWarnings

test('checkWarnings fires once per threshold and re-arms on extra time', () => {
    const fired = new Set();

    assert.equal(Core.checkWarnings(20 * 60, fired), null);
    assert.equal(Core.checkWarnings(15 * 60, fired), 15);
    assert.equal(Core.checkWarnings(14 * 60, fired), null);
    assert.equal(Core.checkWarnings(5 * 60, fired), 5);
    assert.equal(Core.checkWarnings(4 * 60, fired), null);

    // Parent adds 10 min (now 14 min): 5-min re-arms, 15-min does not spam
    assert.equal(Core.checkWarnings(14 * 60, fired), null);
    assert.equal(Core.checkWarnings(5 * 60, fired), 5);

    // Parent adds 30 min (now 35 min): both re-arm
    assert.equal(Core.checkWarnings(35 * 60, fired), null);
    assert.equal(Core.checkWarnings(15 * 60, fired), 15);
});

test('checkWarnings sends one accurate warning when logging in with < 5 min', () => {
    const fired = new Set();
    assert.equal(Core.checkWarnings(3 * 60 + 10, fired), 4);
    assert.equal(Core.checkWarnings(3 * 60, fired), null);
});

test('checkWarnings ignores zero and non-finite values', () => {
    const fired = new Set();
    assert.equal(Core.checkWarnings(0, fired), null);
    assert.equal(Core.checkWarnings(null, fired), null);
    assert.equal(Core.checkWarnings(NaN, fired), null);
});

// ---------------------------------------------------------------------- toISODate

test('toISODate pads month and day', () => {
    assert.equal(Core.toISODate(new Date(2026, 0, 5)), '2026-01-05');
    assert.equal(Core.toISODate(new Date(2026, 11, 20)), '2026-12-20');
});

console.log(`${passed} tests passed`);
