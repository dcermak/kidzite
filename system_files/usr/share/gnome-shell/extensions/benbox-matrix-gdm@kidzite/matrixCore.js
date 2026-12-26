// Pure simulation logic for benbox-matrix-gdm@kidzite. This module deliberately
// has no GJS/GI imports, so it can be unit-tested with plain Node
// (tests/matrixCore.test.js).

// Half-width katakana, as used by the Matrix "digital rain", plus digits.
// Half-width katakana is single-cell wide, so it fits a monospace grid.
export const HALF_WIDTH_KATAKANA =
  "ｦｧｨｩｪｫｬｭｮｯｰｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ";
export const DIGITS = "0123456789";
export const GLYPHS = Object.freeze([...HALF_WIDTH_KATAKANA, ...DIGITS]);

export const MIRROR_PROBABILITY = 0.35;
export const MIN_TRAIL_ROWS = 5;
export const MAX_TRAIL_ROWS = 18;
export const MIN_SPEED = 4;
export const MAX_SPEED = 12;
export const MAX_FRAME_SECONDS = 0.25;

export function shouldAnimate({mapped, animationsEnabled, reducedMotion, powerSaveMode}) {
  // Mutter's PowerSaveMode is 0 for on and -1 when DPMS is unsupported.
  // An unknown state stays static until the display proxy finishes loading.
  return mapped && animationsEnabled && !reducedMotion &&
    (powerSaveMode === 0 || powerSaveMode === -1);
}

/**
 * Deterministic PRNG (mulberry32) so tests can exercise the rain.
 *
 * @param {number} seed - 32-bit seed
 * @returns {() => number} a function returning values in [0, 1)
 */
export function createRandom(seed = 0x9e3779b9) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Pick an integer in [min, max].
 *
 * @param {() => number} random - random number source
 * @param {number} min - inclusive lower bound
 * @param {number} max - inclusive upper bound
 * @returns {number} the chosen integer
 */
function randomInt(random, min, max) {
  return min + Math.floor(random() * (max - min + 1));
}

/**
 * Create the glyphs for one falling strip.
 *
 * Index 0 is the bright leading glyph (the head); increasing indices are the
 * fading trail above it.
 *
 * @param {number} trailRows - number of glyphs in the strip
 * @param {() => number} random - random number source
 * @returns {{char: string, mirror: boolean}[]} the glyphs
 */
function makeGlyphs(trailRows, random) {
  const glyphs = new Array(trailRows);
  for (let index = 0; index < trailRows; index++) {
    glyphs[index] = {
      char: GLYPHS[Math.floor(random() * GLYPHS.length)],
      mirror: random() < MIRROR_PROBABILITY,
    };
  }
  return glyphs;
}

/**
 * Start a new fall for a column.
 *
 * @param {object} column - the column to reset
 * @param {number} rows - number of glyph rows on screen
 * @param {number} maxTrailRows - maximum trail length
 * @param {() => number} random - random number source
 * @param {boolean} initial - true for the initial placement
 */
function resetColumn(column, rows, maxTrailRows, random, initial) {
  const minTrail = Math.min(MIN_TRAIL_ROWS, maxTrailRows);
  column.trailRows = randomInt(random, minTrail, maxTrailRows);
  column.speed = MIN_SPEED + random() * (MAX_SPEED - MIN_SPEED);
  column.glyphs = makeGlyphs(column.trailRows, random);
  if (initial) {
    // Stagger the first frame so the login screen does not start empty.
    column.headRow =
      random() * (rows + column.trailRows) - column.trailRows * 0.5;
  } else {
    // Leave a random gap above the screen before the next fall starts.
    column.headRow = -random() * rows * 0.5 - 1;
  }
  column.generation = (column.generation ?? -1) + 1;
}

/**
 * Create a complete rain simulation.
 *
 * @param {object} options - layout options
 * @param {number} options.columns - number of falling columns
 * @param {number} options.rows - number of glyph rows on screen
 * @param {number} [options.maxTrailRows] - maximum trail length
 * @param {() => number} [options.random] - random number source
 * @returns {{rows: number, maxTrailRows: number, columns: object[]}} rain state
 */
export function createRain({
  columns,
  rows,
  maxTrailRows = MAX_TRAIL_ROWS,
  random = Math.random,
} = {}) {
  if (!Number.isInteger(columns) || columns < 1)
    throw new RangeError("columns must be a positive integer");
  if (!Number.isFinite(rows) || rows < 1)
    throw new RangeError("rows must be at least 1");

  const maxTrail = Math.max(
    1,
    Math.min(Math.floor(maxTrailRows), Math.floor(rows)),
  );
  const rain = {
    rows: Math.floor(rows),
    maxTrailRows: maxTrail,
    columns: new Array(columns),
  };

  for (let index = 0; index < columns; index++) {
    const column = {index};
    resetColumn(column, rain.rows, rain.maxTrailRows, random, true);
    rain.columns[index] = column;
  }

  return rain;
}

/**
 * Advance all columns by `seconds`.
 *
 * @param {object} rain - rain state from createRain()
 * @param {number} seconds - elapsed seconds (clamped to MAX_FRAME_SECONDS)
 * @param {() => number} [random] - random number source
 * @returns {object} the mutated rain state
 */
export function stepRain(rain, seconds, random = Math.random) {
  if (!rain || !Array.isArray(rain.columns)) return rain;
  if (!Number.isFinite(seconds) || seconds <= 0) return rain;

  const dt = Math.min(seconds, MAX_FRAME_SECONDS);
  for (const column of rain.columns) {
    column.headRow += column.speed * dt;
    if (column.headRow - (column.trailRows - 1) > rain.rows)
      resetColumn(column, rain.rows, rain.maxTrailRows, random, false);
  }

  return rain;
}
