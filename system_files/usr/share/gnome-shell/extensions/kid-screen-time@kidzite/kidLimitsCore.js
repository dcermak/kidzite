// Pure logic for kid-screen-time@kidzite. This module deliberately has no
// GJS/GI imports, so it can be unit-tested with plain Node
// (tests/kidLimitsCore.test.js).

export const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export const MINUTE_SECONDS = 60;
// GNOME Shell uses these values in its session history file.
export const USER_STATE_INACTIVE = 0;
export const USER_STATE_ACTIVE = 1;
const MINUTES_PER_DAY = 24 * 60;
const MAX_EXTRA_MINUTES = 12 * 60;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Decide whether stale screen-time estimates must be refreshed before an
 * INACTIVE -> ACTIVE transition.
 *
 * GNOME Shell caches an absolute currentSessionEnd from malcontent-timerd and
 * does not refresh it on resume. Without a refresh, resume compares the
 * advanced wall clock against the stale end time and can lock the session
 * with time remaining (GNOME Shell issue #9544).
 *
 * @param {object} state - current states to evaluate
 * @param {boolean} state.parentalControlsEnabled - whether session limits are on
 * @param {number} state.currentUserState - manager's current user state
 * @param {number} state.newUserState - logind-derived user state
 * @returns {boolean} true if estimates must be refreshed first
 */
export function shouldRefreshEstimatesOnActivation({
  parentalControlsEnabled,
  currentUserState,
  newUserState,
}) {
  return (
    parentalControlsEnabled === true &&
    currentUserState === USER_STATE_INACTIVE &&
    newUserState === USER_STATE_ACTIVE
  );
}

/**
 * Check that `object` has exactly the given keys.
 *
 * @param {object} object - the object to check
 * @param {string[]} keys - the required keys
 * @returns {boolean} true if the key sets match exactly
 */
function hasExactly(object, keys) {
  const objectKeys = Object.keys(object);
  return (
    objectKeys.length === keys.length &&
    keys.every((key) => objectKeys.includes(key))
  );
}

/**
 * Check that a date string is a real calendar date.
 *
 * @param {string} value - a 'YYYY-MM-DD' string
 * @returns {boolean} true if the date exists
 */
function isRealDate(value) {
  const year = parseInt(value.slice(0, 4));
  const month = parseInt(value.slice(5, 7));
  const day = parseInt(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/**
 * Parse an 'HH:MM' string into minutes since midnight.
 *
 * Accepts 00:00 through 24:00 ('24:00' meaning the end of the day).
 *
 * @param {unknown} value - the value to parse
 * @returns {number|null} minutes since midnight (0–1440), or null if invalid
 */
export function parseHHMM(value) {
  if (typeof value !== "string") return null;

  const match = value.match(/^([01]?[0-9]|2[0-4]):([0-5][0-9])$/);
  if (match === null) return null;

  const minutes = 60 * parseInt(match[1]) + parseInt(match[2]);
  return minutes > MINUTES_PER_DAY ? null : minutes;
}

/**
 * Format minutes since midnight as 'HH:MM'.
 *
 * @param {number} minutes - minutes since midnight (0–1440)
 * @returns {string} the 'HH:MM' representation
 */
export function formatHHMM(minutes) {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${String(hours).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * Format a local date as 'YYYY-MM-DD'.
 *
 * @param {Date} date - the local date
 * @returns {string} the ISO-like date string
 */
export function toISODate(date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * Strictly validate a settings file (the JSON content of state.json).
 *
 * Returns a normalized policy, or null if anything at all is wrong. The
 * normalized shape is
 * `{days: {mon: {start, end, minutes}, ...}, extra: {date, minutes}|null}`
 * with times in minutes since midnight.
 *
 * @param {unknown} raw - the parsed JSON value
 * @returns {object|null} the normalized policy, or null if invalid
 */
export function validatePolicy(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;

  const topKeys = Object.keys(raw);
  if (topKeys.length < 1 || topKeys.length > 2) return null;
  if (!topKeys.includes("days")) return null;
  if (topKeys.some((key) => key !== "days" && key !== "extra")) return null;

  const daysRaw = raw.days;
  if (daysRaw === null || typeof daysRaw !== "object" || Array.isArray(daysRaw))
    return null;
  if (!hasExactly(daysRaw, DAY_KEYS)) return null;

  const days = {};
  for (const key of DAY_KEYS) {
    const dayRaw = daysRaw[key];
    if (dayRaw === null || typeof dayRaw !== "object" || Array.isArray(dayRaw))
      return null;
    if (!hasExactly(dayRaw, ["from", "until", "minutes"])) return null;

    const start = parseHHMM(dayRaw.from);
    const end = parseHHMM(dayRaw.until);
    if (start === null || end === null) return null;
    if (start >= end) return null;

    const minutes = dayRaw.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      return null;

    days[key] = { start, end, minutes };
  }

  let extra = null;
  if (raw.extra !== undefined && raw.extra !== null) {
    const extraRaw = raw.extra;
    if (typeof extraRaw !== "object" || Array.isArray(extraRaw)) return null;
    if (!hasExactly(extraRaw, ["date", "minutes"])) return null;

    const date = extraRaw.date;
    if (typeof date !== "string" || !DATE_RE.test(date) || !isRealDate(date))
      return null;

    const minutes = extraRaw.minutes;
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_EXTRA_MINUTES)
      return null;

    extra = { date, minutes };
  }

  return { days, extra };
}

/**
 * Parse and validate the raw contents of state.json.
 *
 * @param {string} contents - the file contents
 * @returns {object|null} the normalized policy, or null if invalid
 */
export function parseStateFile(contents) {
  try {
    return validatePolicy(JSON.parse(contents));
  } catch {
    return null;
  }
}

/**
 * Compute the derived values for one day from the weekly policy.
 *
 * Picks the weekday from the given local date and adds the dated extra time
 * (capped at 1440 minutes); the extra time only applies on its exact date.
 *
 * @param {object|null} policy - a normalized policy from validatePolicy()
 * @param {Date} date - the local date to compute the values for
 * @returns {{day: string, start: number, end: number, minutes: number}|null}
 *   the derived values, or null if there is no policy
 */
export function computeToday(policy, date) {
  if (policy === null) return null;

  const day = DAY_KEYS[(date.getDay() + 6) % 7];
  const weekday = policy.days[day];

  let minutes = weekday.minutes;
  if (policy.extra !== null && policy.extra.date === toISODate(date))
    minutes = Math.min(minutes + policy.extra.minutes, MINUTES_PER_DAY);

  return { day, start: weekday.start, end: weekday.end, minutes };
}

/**
 * Substitute %d / %02d specifiers in a translated template.
 *
 * Same result as GJS's String.prototype.format() for these simple specifiers,
 * but works outside GJS (the unit tests run under plain Node).
 *
 * @param {string} template - a translated string with %d or %02d
 * @param {number[]} values - values for the specifiers, in order
 * @returns {string} the filled-in string
 */
function substitute(template, values) {
  let index = 0;
  return template.replace(/%(02)?d/g, (match, pad) => {
    const value = String(values[index++]);
    return pad ? value.padStart(2, "0") : value;
  });
}

/**
 * Build the translated rows for the panel menu.
 *
 * @param {object|null} policy - a normalized policy from validatePolicy()
 * @param {Date} date - the local date to show the values for
 * @param {Function} gettext - translate a string
 * @param {Function} ngettext - translate a string with plural forms
 * @returns {Array|null} an array of {label, value} rows, or null if there is
 *   no stored policy
 */
export function menuRows(policy, date, gettext, ngettext) {
  const today = computeToday(policy, date);
  if (today === null) return null;

  const rows = [];
  const allDay = today.start === 0 && today.end === MINUTES_PER_DAY;
  rows.push({
    label: gettext("Allowed hours"),
    value: allDay
      ? gettext("All day")
      : `${formatHHMM(today.start)}–${formatHHMM(today.end)}`,
  });

  const limitValue =
    today.minutes === MINUTES_PER_DAY
      ? gettext("No daily limit")
      : substitute(ngettext("%d minute", "%d minutes", today.minutes), [
          today.minutes,
        ]);
  rows.push({ label: gettext("Daily limit"), value: limitValue });

  if (
    policy.extra !== null &&
    policy.extra.date === toISODate(date) &&
    policy.extra.minutes > 0
  ) {
    rows.push({
      label: gettext("Includes extra time"),
      value: substitute(
        ngettext("%d minute", "%d minutes", policy.extra.minutes),
        [policy.extra.minutes],
      ),
    });
  }

  return rows;
}

/**
 * Format the time left before the screen locks, for the panel label.
 *
 * @param {number|null} remainingSecs - seconds left, or null if unknown
 * @param {Function} gettext - translate a string
 * @param {Function} ngettext - translate a string with plural forms
 * @returns {string} the label text, such as '1:12 left' or 'Locked'
 */
export function formatRemaining(remainingSecs, gettext, ngettext) {
  if (
    remainingSecs === null ||
    !Number.isFinite(remainingSecs) ||
    remainingSecs <= 0
  )
    return gettext("Locked");
  if (remainingSecs < MINUTE_SECONDS) return gettext("Less than a minute left");

  const totalMinutes = Math.floor(remainingSecs / MINUTE_SECONDS);
  if (totalMinutes < 60) {
    return substitute(
      ngettext("%d minute left", "%d minutes left", totalMinutes),
      [totalMinutes],
    );
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return substitute(gettext("%d:%02d left"), [hours, minutes]);
}

/**
 * Decide whether a screen-time warning should fire now, updating `fired`.
 *
 * Thresholds above `remainingSecs` are cleared from `fired` so granting
 * extra time or rolling over to a new day re-arms them. If multiple
 * thresholds are crossed at once (e.g. logging in with < 5 min left),
 * all of them are marked fired and a single warning is returned for the
 * actual remaining minutes.
 *
 * @param {number|null} remainingSecs - seconds left, or null if unknown
 * @param {Set<number>} fired - already-fired thresholds (in minutes), mutated
 * @param {number[]} [thresholdsMinutes] - warning thresholds in minutes
 * @returns {number|null} minutes left to announce, or null if no warning
 */
export function checkWarnings(
  remainingSecs,
  fired,
  thresholdsMinutes = [15, 5],
) {
  if (
    remainingSecs === null ||
    !Number.isFinite(remainingSecs) ||
    remainingSecs <= 0
  )
    return null;

  let triggered = false;
  for (const threshold of thresholdsMinutes) {
    const thresholdSecs = threshold * MINUTE_SECONDS;
    if (remainingSecs > thresholdSecs) {
      fired.delete(threshold);
    } else if (!fired.has(threshold)) {
      fired.add(threshold);
      triggered = true;
    }
  }

  return triggered ? Math.ceil(remainingSecs / MINUTE_SECONDS) : null;
}
