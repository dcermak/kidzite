// benbox-matrix-gdm@kidzite: animated Matrix rain on the GDM login screen.
//
// GDM runs GNOME Shell with --mode=gdm. The greeter's screen shield paints an
// opaque #lockDialogGroup background, so this extension adds a black matrix
// layer at the bottom of Main.layoutManager.screenShieldGroup and makes that
// background transparent through stylesheet.css. It is enabled only in the
// "gdm" session mode, so it never touches a user session or the lock screen.

import Cairo from "gi://cairo";
import Clutter from "gi://Clutter";
import Gio from "gi://Gio";
import GLib from "gi://GLib";
import Pango from "gi://Pango";
import PangoCairo from "gi://PangoCairo";
import St from "gi://St";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";

import * as Core from "./matrixCore.js";

const DISPLAY_CONFIG_IFACE = "org.gnome.Mutter.DisplayConfig";
const DISPLAY_CONFIG_PATH = "/org/gnome/Mutter/DisplayConfig";
const FONT_FAMILY = "Noto Sans Mono CJK JP";
const TICK_INTERVAL_MS = 33;
const FONT_HEIGHT_DIVISOR = 36;
const MIN_FONT_PX = 12;
const MAX_FONT_PX = 56;

const HEAD_COLOR = [0.82, 1.0, 0.86];
const TRAIL_COLOR = [0.0, 1.0, 0.35];
const HEAD_ALPHA = 0.95;
const TRAIL_MAX_ALPHA = 0.6;
const TRAIL_MIN_ALPHA = 0.04;

export default class BenboxMatrixGdmExtension extends Extension {
  enable() {
    this._group = Main.layoutManager?.screenShieldGroup ?? null;
    this._layer = null;
    this._rain = null;
    this._strips = [];
    this._fontDescription = null;
    this._cellWidth = 0;
    this._cellHeight = 0;
    this._maxTrailRows = 0;
    this._width = 0;
    this._height = 0;
    this._tickId = 0;
    this._lastTickUs = 0;
    this._displayConfig = null;
    this._displayPowerWatch = null;

    if (!this._group) {
      console.warn("benbox-matrix-gdm: screen shield group not available");
      return;
    }

    this._layer = new St.Widget({
      style_class: "benbox-matrix-layer",
      layout_manager: new Clutter.FixedLayout(),
      reactive: false,
      clip_to_allocation: true,
    });
    this._layer.add_constraint(
      new Clutter.BindConstraint({
        source: this._group,
        coordinate: Clutter.BindCoordinate.ALL,
      }),
    );
    this._group.insert_child_at_index(this._layer, 0);

    const syncAnimation = () => this._syncAnimation();
    this._layer.connect("notify::mapped", syncAnimation);
    St.Settings.get().connectObject(
      "notify::enable-animations", syncAnimation,
      "notify::reduced-motion", syncAnimation,
      this._layer,
    );
    this._watchDisplayPower();
  }

  disable() {
    this._stopTimer();
    this._displayPowerWatch?.cancel();
    this._displayPowerWatch = null;
    this._displayConfig = null;

    this._destroyStrips();
    this._layer?.destroy();
    this._layer = null;
    this._group = null;
    this._rain = null;
    this._fontDescription = null;
    this._width = 0;
    this._height = 0;
  }

  async _watchDisplayPower() {
    const cancellable = new Gio.Cancellable();
    this._displayPowerWatch = cancellable;

    try {
      // Mutter serves this interface from the Shell process; don't block on it.
      const proxy = await Gio.DBusProxy.new(
        Gio.DBus.session,
        Gio.DBusProxyFlags.DO_NOT_AUTO_START |
          Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES,
        null,
        DISPLAY_CONFIG_IFACE,
        DISPLAY_CONFIG_PATH,
        DISPLAY_CONFIG_IFACE,
        cancellable,
      );
      if (cancellable.is_cancelled()) return;

      this._displayConfig = proxy;
      const syncAnimation = () => this._syncAnimation();
      proxy.connectObject(
        "g-properties-changed", syncAnimation,
        "notify::g-name-owner", syncAnimation,
        this._layer,
      );
      this._syncAnimation();
    } catch (error) {
      if (!cancellable.is_cancelled())
        console.warn(`benbox-matrix-gdm: cannot watch display power: ${error.message}`);
    }
  }

  _syncAnimation() {
    const settings = St.Settings.get();
    const powerSaveMode = this._displayConfig
      ?.get_cached_property("PowerSaveMode")?.get_int32();
    const animate = Core.shouldAnimate({
      mapped: this._layer?.is_mapped() ?? false,
      animationsEnabled: settings.enable_animations,
      reducedMotion: settings.reducedMotion === St.ReducedMotion.REDUCE,
      powerSaveMode,
    });
    if (!animate) {
      // Leave the last frame (or the initial black background) in place.
      this._stopTimer();
      return;
    }

    if (this._tickId !== 0) return;

    this._lastTickUs = GLib.get_monotonic_time();
    this._tickId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      TICK_INTERVAL_MS,
      () => {
        this._tick();
        return GLib.SOURCE_CONTINUE;
      },
    );
  }

  _stopTimer() {
    if (this._tickId !== 0) {
      GLib.source_remove(this._tickId);
      this._tickId = 0;
    }
  }

  _tick() {
    if (!this._group || !this._layer) return;

    const width = this._group.width;
    const height = this._group.height;
    if (width <= 0 || height <= 0) return;

    if (width !== this._width || height !== this._height)
      this._rebuild(width, height);

    if (!this._rain) return;

    const now = GLib.get_monotonic_time();
    const elapsed = (now - this._lastTickUs) / GLib.USEC_PER_SEC;
    this._lastTickUs = now;
    if (elapsed > 0) Core.stepRain(this._rain, elapsed, Math.random);

    this._updateStrips();
  }

  _rebuild(width, height) {
    this._destroyStrips();
    this._width = width;
    this._height = height;

    const fontPx = Math.max(
      MIN_FONT_PX,
      Math.min(MAX_FONT_PX, Math.round(height / FONT_HEIGHT_DIVISOR)),
    );
    const metrics = this._measureCell(fontPx);
    this._fontDescription = metrics.fontDescription;
    this._cellWidth = metrics.cellWidth;
    this._cellHeight = metrics.cellHeight;

    const rows = Math.max(1, Math.floor(height / this._cellHeight));
    this._maxTrailRows = Math.max(
      1,
      Math.min(Core.MAX_TRAIL_ROWS, Math.floor(rows / 2)),
    );

    const columns = Math.max(1, Math.ceil(width / this._cellWidth));
    this._rain = Core.createRain({
      columns,
      rows,
      maxTrailRows: this._maxTrailRows,
      random: Math.random,
    });

    for (const column of this._rain.columns) {
      const strip = new St.DrawingArea({
        reactive: false,
        can_focus: false,
      });
      strip.set_size(this._cellWidth, this._maxTrailRows * this._cellHeight);
      strip.set_position(column.index * this._cellWidth, 0);
      strip.connect("repaint", (area) => this._repaintStrip(area, column));
      strip._benboxGeneration = -1;
      this._layer.add_child(strip);
      this._strips.push(strip);
    }
  }

  _measureCell(fontPx) {
    const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 1, 1);
    const cr = new Cairo.Context(surface);
    const layout = PangoCairo.create_layout(cr);
    const fontDescription = Pango.FontDescription.from_string(FONT_FAMILY);
    fontDescription.set_weight(Pango.Weight.BOLD);
    fontDescription.set_absolute_size(fontPx * Pango.SCALE);
    layout.set_font_description(fontDescription);
    layout.set_text("ｦ", -1);
    const [cellWidth, cellHeight] = layout.get_pixel_size();
    cr.$dispose();
    surface.finish();
    return {
      fontDescription,
      cellWidth: Math.max(1, cellWidth),
      cellHeight: Math.max(1, cellHeight),
    };
  }

  _destroyStrips() {
    for (const strip of this._strips) strip.destroy();
    this._strips = [];
  }

  _updateStrips() {
    if (!this._rain) return;

    for (let index = 0; index < this._strips.length; index++) {
      const strip = this._strips[index];
      const column = this._rain.columns[index];
      // Move the existing texture without reallocating the drawing area.
      strip.translation_y = Math.round(
        (column.headRow - (this._maxTrailRows - 1)) * this._cellHeight,
      );
      if (strip._benboxGeneration !== column.generation) {
        strip._benboxGeneration = column.generation;
        strip.queue_repaint();
      }
    }
  }

  _repaintStrip(area, column) {
    if (!this._fontDescription) return;

    const cr = area.get_context();
    const layout = PangoCairo.create_layout(cr);
    layout.set_font_description(this._fontDescription);

    const glyphs = column.glyphs;
    for (let distance = 0; distance < glyphs.length; distance++) {
      const localRow = this._maxTrailRows - 1 - distance;
      if (localRow < 0) break;

      const glyph = glyphs[distance];
      layout.set_text(glyph.char, -1);

      if (distance === 0) {
        cr.setSourceRGBA(
          HEAD_COLOR[0],
          HEAD_COLOR[1],
          HEAD_COLOR[2],
          HEAD_ALPHA,
        );
      } else {
        const progress = distance / Math.max(1, glyphs.length - 1);
        const alpha = Math.max(
          TRAIL_MIN_ALPHA,
          TRAIL_MAX_ALPHA * (1 - progress) * (1 - progress),
        );
        cr.setSourceRGBA(
          TRAIL_COLOR[0],
          TRAIL_COLOR[1],
          TRAIL_COLOR[2],
          alpha,
        );
      }

      const y = localRow * this._cellHeight;
      if (glyph.mirror) {
        cr.save();
        cr.translate(this._cellWidth, y);
        cr.scale(-1, 1);
        cr.moveTo(0, 0);
        PangoCairo.show_layout(cr, layout);
        cr.restore();
      } else {
        cr.moveTo(0, y);
        PangoCairo.show_layout(cr, layout);
      }
    }

    cr.$dispose();
  }
}
