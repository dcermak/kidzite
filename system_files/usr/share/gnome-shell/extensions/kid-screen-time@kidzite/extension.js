// kid-screen-time@kidzite: show the kid how much screen time is left.
//
// The countdown comes from the shell's own TimeLimitsManager
// (Main.timeLimitsManager.dailyLimitTime), which under parental controls
// returns the time at which GNOME Shell locks the session. The menu shows
// today's policy from /var/lib/kid-limits/state.json (root-owned, 0644), the
// same file the kid-limits helper applies to AccountsService. The extension
// has no D-Bus calls of its own.
//
// The one exception to being display-only is a narrowly scoped workaround for
// GNOME Shell issue #9544: TimeLimitsManager caches an absolute
// currentSessionEnd and does not refresh it on resume, so it can lock with
// time still remaining. The same stale estimate can expire while the machine
// is idle but awake. The workaround refreshes the estimate on activation and
// before enforcing an expired prediction while idle. It runs on the lock
// screen; the indicator and extra warnings do not.
//
// Warnings at 15 and 5 minutes left are added on top of GNOME's own 60 s
// warning. If the shell breaks this extension, GNOME disables it and the kid
// loses the display; the limits themselves still apply.

import GObject from "gi://GObject";
import GLib from "gi://GLib";
import Gio from "gi://Gio";
import Clutter from "gi://Clutter";
import St from "gi://St";

import {
  Extension,
  gettext as _,
  ngettext,
} from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import * as MessageTray from "resource:///org/gnome/shell/ui/messageTray.js";

import * as Core from "./kidLimitsCore.js";
import { installTimeLimitsWorkaround } from "./timeLimitsWorkaround.js";

const STATE_FILE = "/var/lib/kid-limits/state.json";

const WARNING_THRESHOLDS_MINUTES = [15, 5];

// How often the countdown is refreshed between manager notifications
const TICK_INTERVAL_SECONDS = 60;

const INDICATOR_ROLE = "kid-screen-time-indicator";

const KidScreenTimeIndicator = GObject.registerClass(
  class KidScreenTimeIndicator extends PanelMenu.Button {
    _init() {
      super._init(0.0, _("Screen time"), false);

      this._label = new St.Label({
        text: "",
        y_align: Clutter.ActorAlign.CENTER,
        y_expand: true,
      });
      this.add_child(this._label);

      this._hoursItem = new PopupMenu.PopupMenuItem("", { reactive: false });
      this._minutesItem = new PopupMenu.PopupMenuItem("", { reactive: false });
      this._extraItem = new PopupMenu.PopupMenuItem("", { reactive: false });
      this._scheduleHeading = new PopupMenu.PopupSeparatorMenuItem(_("Today"));

      this.menu.addMenuItem(this._scheduleHeading);
      this.menu.addMenuItem(this._hoursItem);
      this.menu.addMenuItem(this._minutesItem);
      this.menu.addMenuItem(this._extraItem);

      this._extraItem.visible = false;
    }

    setRows(rows) {
      if (rows === null) {
        this._scheduleHeading.visible = false;
        this._hoursItem.visible = false;
        this._minutesItem.visible = false;
        this._extraItem.visible = false;
        return;
      }

      const [hours, minutes, ...extras] = rows;
      this._scheduleHeading.visible = true;
      this._hoursItem.visible = true;
      this._hoursItem.label.text = `${hours.label}: ${hours.value}`;
      this._minutesItem.visible = true;
      this._minutesItem.label.text = `${minutes.label}: ${minutes.value}`;

      if (extras.length > 0) {
        this._extraItem.visible = true;
        this._extraItem.label.text = `${extras[0].label}: ${extras[0].value}`;
      } else {
        this._extraItem.visible = false;
      }
    }

    setCountdown(text) {
      this._label.text = text;
    }

    get countdownText() {
      return this._label.text;
    }
  },
);

export default class KidScreenTimeExtension extends Extension {
  enable() {
    this._limitTimeId = 0;
    this._limitEnabledId = 0;
    this._stateId = 0;
    this._sessionModeId = 0;
    this._tickId = 0;
    this._menuOpenId = 0;
    this._indicator = null;
    this._restoreTimeLimits = null;
    this._file = Gio.File.new_for_path(STATE_FILE);
    this._notifier = new ScreenTimeNotifier();

    const manager = Main.timeLimitsManager;
    if (manager) {
      this._restoreTimeLimits = installTimeLimitsWorkaround(manager);
      this._limitTimeId = manager.connect("notify::daily-limit-time", () =>
        this._updateCountdown(),
      );
      this._limitEnabledId = manager.connect(
        "notify::daily-limit-enabled",
        () => this._updateCountdown(),
      );
      this._stateId = manager.connect("notify::state", () =>
        this._updateCountdown(),
      );
    }

    this._sessionModeId = Main.sessionMode.connect("updated", () =>
      this._syncIndicator(),
    );
    this._syncIndicator();
  }

  _syncIndicator() {
    if (Main.sessionMode.isLocked) {
      this._destroyIndicator();
      this._notifier.dismiss();
      return;
    }

    if (this._indicator) return;

    this._indicator = new KidScreenTimeIndicator();
    Main.panel.addToStatusArea(INDICATOR_ROLE, this._indicator);
    this._menuOpenId = this._indicator.menu.connect(
      "open-state-changed",
      (_menu, isOpen) => {
        if (isOpen) this._updateMenu();
      },
    );

    this._tickId = GLib.timeout_add_seconds(
      GLib.PRIORITY_DEFAULT,
      TICK_INTERVAL_SECONDS,
      () => {
        this._updateCountdown();
        return GLib.SOURCE_CONTINUE;
      },
    );

    this._updateCountdown();
    this._updateMenu();
  }

  _destroyIndicator() {
    if (this._tickId !== 0) {
      GLib.source_remove(this._tickId);
      this._tickId = 0;
    }

    if (this._indicator?.menu && this._menuOpenId !== 0)
      this._indicator.menu.disconnect(this._menuOpenId);
    this._menuOpenId = 0;

    this._indicator?.destroy();
    this._indicator = null;
  }

  disable() {
    if (this._sessionModeId !== 0) {
      Main.sessionMode.disconnect(this._sessionModeId);
      this._sessionModeId = 0;
    }
    this._restoreTimeLimits?.();
    this._restoreTimeLimits = null;

    const manager = Main.timeLimitsManager;
    if (manager) {
      if (this._limitTimeId !== 0) manager.disconnect(this._limitTimeId);
      if (this._limitEnabledId !== 0) manager.disconnect(this._limitEnabledId);
      if (this._stateId !== 0) manager.disconnect(this._stateId);
    }
    this._limitTimeId = 0;
    this._limitEnabledId = 0;
    this._stateId = 0;

    this._destroyIndicator();
    this._notifier?.destroy();
    this._notifier = null;
    this._file = null;
  }

  _updateCountdown() {
    if (!this._indicator) return;

    const manager = Main.timeLimitsManager;
    if (!manager || !manager.parentalControlsSessionLimitsEnabled) {
      this._indicator.visible = false;
      this._notifier.reset();
      return;
    }

    this._indicator.visible = true;

    const dueTime = manager.dailyLimitTime;
    // 0 means the child is idle or limits are inactive; undefined means
    // estimated times have not been fetched yet. Keep the last displayed
    // value instead of overwriting with "Locked" or NaN.
    if (!Number.isFinite(dueTime) || dueTime === 0) return;

    const remaining = Math.max(dueTime - manager.getCurrentTime(), 0);
    this._indicator.setCountdown(Core.formatRemaining(remaining, _, ngettext));
    this._notifier.update(remaining);
  }

  _updateMenu() {
    if (!this._indicator) return;

    const policy = this._readPolicy();
    this._indicator.setRows(Core.menuRows(policy, new Date(), _, ngettext));
  }

  _readPolicy() {
    try {
      const [, contents] = this._file.load_contents(null);
      return Core.parseStateFile(new TextDecoder().decode(contents));
    } catch {
      return null;
    }
  }
}

// One-shot notifications at 15 and 5 minutes left. GNOME's own manager shows
// a separate notification 60 s before the lock; we only add the earlier ones.
class ScreenTimeNotifier {
  constructor() {
    this._source = null;
    this._fired = new Set();
  }

  update(remainingSecs) {
    const minutesLeft = Core.checkWarnings(
      remainingSecs,
      this._fired,
      WARNING_THRESHOLDS_MINUTES,
    );
    if (minutesLeft !== null) this._notify(minutesLeft);
  }

  reset() {
    this._fired.clear();
  }

  _notify(minutesLeft) {
    if (this._source === null) {
      this._source = new MessageTray.Source({
        title: _("Screen time"),
        icon: new Gio.ThemedIcon({ name: "preferences-system-time-symbolic" }),
      });
      this._source.connect("destroy", () => (this._source = null));
      Main.messageTray.add(this._source);
    }

    const notification = new MessageTray.Notification({
      source: this._source,
      title: ngettext(
        "%d minute of screen time left",
        "%d minutes of screen time left",
        minutesLeft,
      ).format(minutesLeft),
      body: _("The computer will lock when the time is used up."),
      urgency: MessageTray.Urgency.HIGH,
    });
    this._source.addNotification(notification);
  }

  dismiss() {
    this._source?.destroy();
    this._source = null;
  }

  destroy() {
    this.reset();
    this.dismiss();
  }
}
