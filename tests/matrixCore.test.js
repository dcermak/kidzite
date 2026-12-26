// Unit tests for matrixCore.js and the GDM matrix extension metadata.
// Run with `node tests/matrixCore.test.js` (part of `just test-extension`).

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as Core from '../system_files/usr/share/gnome-shell/extensions/benbox-matrix-gdm@kidzite/matrixCore.js';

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

const EXT_DIR = new URL(
    '../system_files/usr/share/gnome-shell/extensions/benbox-matrix-gdm@kidzite/',
    import.meta.url,
);

// ------------------------------------------------------------------ metadata

test('extension metadata is GDM-only and targets GNOME Shell 51', () => {
    const metadata = JSON.parse(
        readFileSync(new URL('metadata.json', EXT_DIR), 'utf8'),
    );

    assert.equal(metadata.uuid, 'benbox-matrix-gdm@kidzite');
    assert.deepEqual(metadata['shell-version'], ['51']);
    assert.deepEqual(metadata['session-modes'], ['gdm']);
});

test('GDM dconf enables the system extension and leaves user installation off', () => {
    const dconf = readFileSync(
        new URL('../system_files/etc/dconf/db/gdm.d/99-benbox-matrix', import.meta.url),
        'utf8',
    );

    assert.match(dconf, /^\[org\/gnome\/shell\]$/m);
    assert.match(dconf, /^disable-user-extensions=false$/m);
    assert.match(dconf, /^allow-extension-installation=false$/m);
    assert.match(dconf, /^enabled-extensions=\['benbox-matrix-gdm@kidzite'\]$/m);
    assert.match(dconf, /^disabled-extensions=@as \[\]$/m);
});

test('stylesheet lets the matrix layer show through the greeter', () => {
    const css = readFileSync(new URL('stylesheet.css', EXT_DIR), 'utf8');

    assert.match(css, /#lockDialogGroup\s*{[^}]*background-color:\s*transparent;/);
    assert.match(css, /\.benbox-matrix-layer\s*{[^}]*background-color:\s*#000000;/);
});

// ----------------------------------------------------------- animation state

const activeGreeter = {
    mapped: true,
    animationsEnabled: true,
    reducedMotion: false,
    powerSaveMode: 0,
};

test('rain only animates while the greeter is mapped and motion is allowed', () => {
    assert.equal(Core.shouldAnimate(activeGreeter), true);
    assert.equal(Core.shouldAnimate({...activeGreeter, mapped: false}), false);
    assert.equal(Core.shouldAnimate({...activeGreeter, animationsEnabled: false}), false);
    assert.equal(Core.shouldAnimate({...activeGreeter, reducedMotion: true}), false);
});

test('rain pauses in display power-save modes and while power state is unknown', () => {
    for (const powerSaveMode of [1, 2, 3, undefined])
        assert.equal(Core.shouldAnimate({...activeGreeter, powerSaveMode}), false);

    // Displays without DPMS support can still show the animation.
    assert.equal(Core.shouldAnimate({...activeGreeter, powerSaveMode: -1}), true);
});

// -------------------------------------------------------------------- glyphs

test('glyphs are half-width katakana and digits', () => {
    for (const char of Core.GLYPHS) {
        const code = char.codePointAt(0);
        const isKatakana = code >= 0xff66 && code <= 0xff9d;
        const isDigit = code >= 0x30 && code <= 0x39;
        assert.ok(isKatakana || isDigit, `unexpected glyph ${char}`);
    }

    for (const char of 'ｦｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789')
        assert.ok(Core.GLYPHS.includes(char), `missing glyph ${char}`);

    assert.equal(new Set(Core.GLYPHS).size, Core.GLYPHS.length);
});

// ----------------------------------------------------------------------- rng

test('createRandom is deterministic and stays in [0, 1)', () => {
    const first = Core.createRandom(42);
    const second = Core.createRandom(42);

    for (let index = 0; index < 32; index++) {
        const value = first();
        assert.equal(value, second());
        assert.ok(value >= 0 && value < 1);
    }
});

// ---------------------------------------------------------------------- rain

test('createRain builds bounded columns and glyph strips', () => {
    const rain = Core.createRain({
        columns: 20,
        rows: 30,
        maxTrailRows: 12,
        random: Core.createRandom(7),
    });

    assert.equal(rain.rows, 30);
    assert.equal(rain.maxTrailRows, 12);
    assert.equal(rain.columns.length, 20);

    for (const column of rain.columns) {
        assert.ok(
            column.trailRows >= Core.MIN_TRAIL_ROWS &&
            column.trailRows <= 12,
        );
        assert.equal(column.glyphs.length, column.trailRows);
        assert.ok(
            column.speed >= Core.MIN_SPEED && column.speed <= Core.MAX_SPEED,
        );
        assert.ok(Number.isFinite(column.headRow));

        for (const glyph of column.glyphs) {
            assert.ok(Core.GLYPHS.includes(glyph.char));
            assert.equal(typeof glyph.mirror, 'boolean');
        }
    }
});

test('createRain clamps trails to the available rows and rejects bad sizes', () => {
    const rain = Core.createRain({
        columns: 2,
        rows: 3,
        maxTrailRows: 99,
        random: Core.createRandom(1),
    });

    assert.equal(rain.maxTrailRows, 3);
    for (const column of rain.columns) {
        assert.equal(column.trailRows, 3);
        assert.equal(column.glyphs.length, 3);
    }

    assert.throws(() => Core.createRain({columns: 0, rows: 10}), RangeError);
    assert.throws(() => Core.createRain({columns: 1, rows: 0}), RangeError);
});

test('stepRain advances columns by speed * dt', () => {
    const rain = Core.createRain({
        columns: 1,
        rows: 100,
        maxTrailRows: 10,
        random: Core.createRandom(1),
    });
    const column = rain.columns[0];
    column.headRow = 0;
    const speed = column.speed;

    Core.stepRain(rain, 0.1, Core.createRandom(2));
    assert.ok(Math.abs(column.headRow - speed * 0.1) < 1e-9);
});

test('stepRain clamps large frames and ignores invalid deltas', () => {
    const rain = Core.createRain({
        columns: 1,
        rows: 100,
        maxTrailRows: 10,
        random: Core.createRandom(1),
    });
    const column = rain.columns[0];
    column.headRow = 0;

    Core.stepRain(rain, 10, Core.createRandom(2));
    assert.ok(column.headRow <= column.speed * Core.MAX_FRAME_SECONDS + 1e-9);

    const before = column.headRow;
    Core.stepRain(rain, 0, Core.createRandom(3));
    Core.stepRain(rain, -1, Core.createRandom(3));
    Core.stepRain(rain, NaN, Core.createRandom(3));
    assert.equal(column.headRow, before);
});

test('stepRain wraps columns below the screen and regenerates glyphs', () => {
    const rain = Core.createRain({
        columns: 1,
        rows: 20,
        maxTrailRows: 8,
        random: Core.createRandom(4),
    });
    const column = rain.columns[0];
    column.headRow = 100;
    const generation = column.generation;
    const glyphs = column.glyphs;

    Core.stepRain(rain, 0.1, Core.createRandom(5));

    assert.ok(column.generation > generation);
    assert.notEqual(column.glyphs, glyphs);
    assert.equal(column.glyphs.length, column.trailRows);
    assert.ok(column.headRow < 0);
});

console.log(`${passed} tests passed`);
