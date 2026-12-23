// GNOME Shell 51 TimeLimitsManager hooks. No Shell imports so the hooks can
// be tested with a mock manager. The manager still makes all lock decisions.
import {
  shouldRefreshEstimatesOnActivation,
  USER_STATE_INACTIVE,
} from "./kidLimitsCore.js";

function override(manager, name, wrap) {
  const original = manager[name];
  const hadOwn = Object.hasOwn(manager, name);
  const wrapped = wrap(original);
  manager[name] = wrapped;
  return () => {
    if (manager[name] !== wrapped) return;
    if (hadOwn) manager[name] = original;
    else delete manager[name];
  };
}

export function installTimeLimitsWorkaround(manager) {
  if (
    typeof manager._updateUserState !== "function" ||
    typeof manager._calculateUserStateFromLogind !== "function" ||
    typeof manager._updateState !== "function" ||
    typeof manager._updateEstimatedTimes !== "function" ||
    typeof manager.getCurrentTime !== "function"
  ) {
    console.warn(
      "kid-screen-time: TimeLimitsManager internals unavailable; workaround disabled",
    );
    return () => {};
  }

  let pending = null;
  function getRefresh() {
    if (!pending) {
      pending = {
        estimate: manager._estimatedTimes,
        hasIdleFallback: false,
        done: Promise.resolve()
          .then(() => manager._updateEstimatedTimes())
          .then(
            () => true,
            (error) => {
              console.warn(
                `kid-screen-time: could not refresh screen time estimates: ${error.message}`,
              );
              return false;
            },
          )
          .finally(() => {
            pending = null;
          }),
      };
    }
    return pending;
  }

  const restoreUpdateState = override(manager, "_updateState", (original) =>
    function (...args) {
      const estimate = this._estimatedTimes;
      if (
        !this._starting &&
        this.parentalControlsSessionLimitsEnabled &&
        this._userState === USER_STATE_INACTIVE &&
        this._loginUser &&
        Array.isArray(estimate) &&
        // A new tuple is Shell's recheck after the refresh; use it as-is.
        (!pending || pending.estimate === estimate)
      ) {
        const [limitReached, , sessionEnd, nextSessionStart] = estimate;
        const now = this.getCurrentTime();
        // Refresh an expired prediction while idle. Let Shell handle a
        // confirmed limit and refresh on entry to the next allowed window.
        if (
          limitReached === false &&
          Number.isFinite(sessionEnd) &&
          Number.isFinite(nextSessionStart) &&
          sessionEnd <= now && now < nextSessionStart
        ) {
          const refresh = getRefresh();
          if (!refresh.hasIdleFallback) {
            refresh.hasIdleFallback = true;
            const loginUser = this._loginUser;
            // _updateEstimatedTimes() calls back into _updateState() with a
            // new tuple on success. If it fails, run the original check on
            // the old tuple unless another update or shutdown superseded it.
            refresh.done
              .then((ok) => {
                if (
                  !ok &&
                  this._loginUser === loginUser &&
                  this._estimatedTimes === estimate
                ) {
                  original.apply(this, args);
                }
              })
              .catch((error) => {
                console.warn(
                  `kid-screen-time: could not update limit state: ${error.message}`,
                );
              });
          }
          return;
        }
      }
      return original.apply(this, args);
    },
  );

  const restoreUpdateUserState = override(manager, "_updateUserState", (original) =>
    async function (...args) {
      if (
        !this._starting &&
        this._loginUser &&
        shouldRefreshEstimatesOnActivation({
          parentalControlsEnabled: this.parentalControlsSessionLimitsEnabled,
          currentUserState: this._userState,
          newUserState: this._calculateUserStateFromLogind(),
        })
      ) {
        await getRefresh().done;
      }
      return original.apply(this, args);
    },
  );

  return () => {
    restoreUpdateUserState();
    restoreUpdateState();
  };
}
