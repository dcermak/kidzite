# kidzite: BenBox — a locked-down Bazzite GNOME

A Bazzite for a kid that would just play forever and needs guardrails.
Presented to the user as **BenBox** (see [BenBox branding](#benbox-branding)).

## What's in the image

| Piece | Where | Effect |
|---|---|---|
| `malcontent-tools`, `malcontent-control` | Fedora packages | `malcontent-client` CLI + Parental Controls app |
| Dash to Panel | Fedora packages, in `/usr/share/gnome-shell/extensions` | KDE-style taskbar protected from deletion |
| dconf database `kid` | `/etc/dconf/db/kid.d/` | Lockdown for **child accounts only** (see below) |
| `kid-setup` | `/usr/bin/kid-setup` | Applies everything per-user on the laptop |
| Default block list | `/usr/share/kidlock/blocked-apps.txt` | Flatseal, Warehouse, Extension Manager, DistroShelf, etc |
| Removed packages | `build_files/build.sh` | Removes Bazzite Portal, Tailscale, GNOME Web, unused admin tools, and other apps listed in the build script. Keeps the firewall, disk service, and update stack. |
| System flatpaks | `system_files/usr/share/flatpak/preinstall.d/`, `kidzite-flatpak-preinstall.service` | Installs the flatpaks from the `.preinstall` files into the system installation on boot |
| Podman admin-only | `build_files/build.sh` | `/usr/bin/podman` runs only for root and the `wheel` group |
| Bazzite recipes admin-only | `build_files/build.sh` | Only root and the `wheel` group can use the shipped recipe catalog, `ujust`, and `ujust-picker`. Plain `just` still works. |
| Admin-only actions | `/usr/share/polkit-1/rules.d/00-kidlock-*.rules` | Standard accounts cannot manage Bazzite update services, run direct rpm-ostree upgrades or repository refreshes, request a firmware or boot menu restart, or change system Flatpak remotes. Admin accounts must authenticate. Ordinary reboot and Flatpak updates keep their existing policy. |
| No text consoles | `/usr/lib/systemd/logind.conf.d/50-kidlock-no-vt.conf` | No VT login prompt, would bypass macontent |
| SSH admin-only | `/etc/ssh/sshd_config.d/50-kidlock.conf` + `kid-setup` | `AllowGroups wheel` denies every standard account, `kid-setup` adds a per-kid `DenyUsers` entry |
| System clock admin-only | `/usr/share/polkit-1/rules.d/00-kidlock-timedate.rules` | Standard accounts cannot change the system clock, time zone, hardware clock mode, or automatic time sync |
| Signature policy | `/etc/containers/policy.json`, `registries.d/kidzite.yaml`, `/etc/pki/containers/kidzite.pub` | Laptop only accepts updates signed with the repo key |
| kid-limits | `/usr/libexec/kid-limits`, `kid-limits.service`, `kid-limits.timer` | Fetches the screen-time policy from an external source every 60 s (see [kid-limits](#kid-limits)) |
| fapolicyd | `/etc/fapolicyd/` | Optional [host app checks](#host-app-checks) for enrolled child accounts |
| GNOME screen-time recovery | `build_files/gnome-screen-time-recovery.patch` | Preserves recorded usage after crashes and reboots without counting downtime (see [Screen-time recovery](#screen-time-recovery)) |
| BenBox branding | `build_files/build.sh`, `system_files/usr/share/benbox/` | OS shows up as **BenBox** everywhere; custom logo at boot and on the login screen (see below) |

## BenBox branding

The image renames the OS to **BenBox** and ships pre-rendered PNG logos in
`system_files/` (so no image conversion happens during the container build) for:

- the Plymouth boot splash (`system_files/usr/share/plymouth/themes/benbox/`, based on the `spinner` theme)
- the GDM login screen (`org.gnome.login-screen logo` via `/etc/dconf/db/gdm.d/99-benbox-logo`)
- Settings > System > About (`LOGO=distributor-logo-benbox` in `os-release` + hicolor icon)

The name itself shows up in `/usr/lib/os-release` (`NAME`, `PRETTY_NAME`,
`VARIANT`, `DEFAULT_HOSTNAME`), so GNOME About and the GRUB boot menu entries
of new deployments say BenBox. `ID`/`VARIANT_ID` keep their Bazzite values so
Bazzite tooling keeps working. Already-installed deployments keep their old GRUB
title until the first update.

### Changing the logo

The full-resolution source artwork lives in `assets/` (excluded from the
container build context via `.containerignore`). To swap the logo:

1. Replace `assets/logo.png` with a square PNG with transparent background.
2. Run the generator script (requires `python3-pillow`):
   ```
   ./assets/generate-logos.py
   ```
   This updates:
   - `system_files/usr/share/benbox/logo.png` (80px tall, trimmed transparent PNG, for GDM)
   - `system_files/usr/share/plymouth/themes/benbox/watermark.png` (128×128 transparent, for Plymouth)
   - `system_files/usr/share/icons/hicolor/512x512/apps/distributor-logo-benbox.png` (512×512 on a `#17172e` rounded dark plate so the white wordmark stays visible in light mode)
3. Commit the updated files, push, and rebuild/update.

## System clock protection

Malcontent uses the system clock and time zone to decide when daily limits start
and end, more importantly, it merges overlapping time periods. So the kid could
cheat by reseting the time over and over again. The image's polkit rule denies
changes through GNOME's Date & Time settings and `timedatectl` for standard
accounts, preventing this angle.

## System flatpaks

Flatpaks cannot be stored in `/var/lib/flatpak` inside the container image, so
the image ships flatpak's `preinstall.d` list and a oneshot service
(`kidzite-flatpak-preinstall.service`) that runs `flatpak preinstall` on
boot. To add your own flatpaks into the image, extend
`system_files/usr/share/flatpak/preinstall.d/50-kidzite.preinstall` (the syntax
is pretty clear).

## Child-only lockdown (dconf `kid` database)
- Locked: only these extensions load: Dash to Panel, Applications Menu,
  AppIndicator, Bazaar integration
- Locked: no installing extensions & no Looking Glass developer console
- Starting taskbar pins: Firefox, Steam, Bazaar, Files (the child can change them)

The admin account is untouched: `kid-setup` gives only the child's uid the `kid`
database, through dconf's per-user profile `/run/dconf/user/<uid>`.

### kid-limits

A root service (`kid-limits.timer`, every 60 s) fetches a JSON policy file over
HTTPS and writes malcontent's native session limits, so GNOME Shell enforces
them, also offline (data format, see
[kid-limits-data-format.md](kid-limits-data-format.md))

Run `kid-setup` with `--url` to configure the service (see [Create and lock the
child account](#create-and-lock-the-child-account)). It saves the account name and
HTTPS URL in `/etc/kid-limits.conf`, owned by root with mode `0600`. The service
skips runs until the file exists.

The cached policy is in `/var/lib/kid-limits/state.json`. The child can read it
but cannot change it. The service saves a new policy after it verifies today's
limits in AccountsService. If an update fails, it keeps the cached policy and
tries to restore any native limits it changed.

Read the current limits via:
```bash
sudo /usr/libexec/kid-limits get
```

### Screen-time recovery

GNOME Shell saves its session transitions in
`~/.local/share/gnome-shell/session-active-history.json`. An interrupted Shell
can leave the history ending in `ACTIVE`. Without recovery, the next Shell
instance can send malcontent a usage span that includes time between sessions.

Kidzite patches GNOME Shell to checkpoint the current active interval every 30
seconds while parental session limits are enabled. It treats the lock screen
as inactive even if logind still reports the user as not idle. After any Shell
restart, including a crash on the same boot, the new instance closes an
unfinished span at its last valid checkpoint. If there is no checkpoint, it
drops the unmatched start. It submits completed spans to malcontent before
asking for the first limit estimate. This preserves recorded usage but cannot
restore activity since the last checkpoint or remove an inflated span malcontent
already stored.

The image build applies and tests the patch against the installed GNOME Shell.
The systemd user unit loads the patched module before extensions start.

### kid-screen-time extension

`kid-screen-time@kidzite` (in `/usr/share/gnome-shell/extensions`, enabled and
locked via the `kid` dconf database) shows the child how much screen time is
left: a countdown in the top bar ("1:12 left", "Locked" once the limit is
reached) and a menu with today's allowed hours, daily limit and any extra time
from `state.json`.

To work around GNOME Shell issue
[#9544](https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/9544), the extension
refreshes the screen-time estimate before GNOME marks the session active on
resume. If GNOME's timer expires while the machine is awake but idle, the
extension also refreshes the estimate before GNOME decides whether to lock.
GNOME still enforces the daily allowance and bedtime. The workaround runs on
the lock screen without showing the indicator or extra warnings.

Maintenance recipes: `just i18n-pot`, `just i18n-update`, `just i18n-compile`

If a GNOME update breaks the extension, GNOME turns it off and the child loses
the display but the limits still apply.


## Post Bazzite install steps

- the kid's account
- the app filter and screen-time limits via `kid-setup`
- firmware password, USB boot off
- Steam Family settings, DNS filtering on your router (optional)

### Create and lock the child account

1. Settings > System > Users > Add User > **Standard**. Set a password.
2. Apply the lockdown and give `kid-limits` the URL of the published policy:

   ```bash
   sudo kid-setup kidname --url 'https://example.com/settings.json'
   ```

   To apply just the lockdown or update the app filter, run `sudo kid-setup
   kidname` without `--url`. This doesn't change the existing `kid-limits`
   configuration. Changing the screen-time limits goes through the policy JSON.
   Rerun this command after upgrading an existing Kidzite system to remove the
   old Bazzite Portal autostart entry from the child's home.

3. Have the child log out and in again.

To block more apps, put extra lines in `/etc/kidlock/blocked-apps.txt` and run
`kid-setup` again. Each run rebuilds the malcontent filter from the built-in
list and your additions.

### Host app checks

The service is off by default. From the parent account, prepare the child's
policy and start the service for this boot:

```bash
sudo kid-setup kidname --prepare-app-checks
sudo systemctl start fapolicyd.service
```

This leaves the screen-time URL unchanged unless you also pass `--url`.
Rerun it after an image upgrade so the rule file gets the current exceptions.
A fresh image starts the service in permissive mode. Check which filesystems
the daemon watches with `sudo fapolicyd-cli --check-watch_fs`. Review decisions
with `sudo journalctl -b -t fapolicyd`.

#### Switching modes

To **enforce** the policy, run as root:

```bash
sed -i -E 's/^[[:space:]]*permissive[[:space:]]*=.*/permissive = 0/' /etc/fapolicyd/fapolicyd.conf &&
  systemctl restart fapolicyd.service
```

To return to **permissive** mode, which logs denials without blocking them, run as root:

```bash
sed -i -E 's/^[[:space:]]*permissive[[:space:]]*=.*/permissive = 1/' /etc/fapolicyd/fapolicyd.conf &&
  systemctl restart fapolicyd.service
```

Parent and unenrolled accounts have no app restrictions from this policy.
The default Steam directory is an exception and can also run files the child
places there. Other Steam libraries are not supported. The policy checks file
access by path, so a runtime that mounts its files under a path outside the
Steam directory still needs a rule of its own: the Steam Linux Runtime preloads
`extest/libextest.so` from `/usr/lib64` and `/usr/lib`, and those two
directories are allowed explicitly. Flatpak payloads under `/var/lib/flatpak`,
including Mission Center's `magpie` helper, are allowed as well. Shell scripts
shipped in `/usr/bin` and `/usr/libexec`, such as `bazzite-steam`, can be
executed directly: the policy only denies `execute`, so the child could already
run them with `bash <script>`.

Before removing a child account, remove its rule at
`/etc/fapolicyd/rules.d/40-kidzite-<UID>.rules` so a reused numeric user ID
cannot inherit the rule. Restart fapolicyd if it is running.

### BIOS

BIOS/UEFI admin password, booting from USB off

### Test as the child

- [ ] Flatseal, Warehouse, Extension Manager don't appear in search or the menu
- [ ] In the terminal, `flatpak run com.github.tchx84.Flatseal` is refused
- [ ] In the terminal, `flatpak install --user flathub <any app>` is refused
- [ ] Bazaar refuses to install anything
- [ ] In the terminal, `sudo -v` fails (not an admin)
- [ ] The child cannot change the date, time, time zone, or automatic time sync in Settings > System > Date & Time. Check that the controls remain available to the admin.
- [ ] `distrobox` isn't found; `podman` gives "Permission denied"
- [ ] `brew` is not installed (`command -v brew` prints nothing and `/home/linuxbrew` is gone)
- [ ] "System Updater" is not in the menu (`command -v bazzite-updater` prints nothing)
- [ ] In the child's terminal, `bazzite-rollback-helper current` gives "Permission denied" and `systemctl start uupd-manual.service` is denied without an authentication prompt
- [ ] On your admin account, `systemctl --no-ask-password start uupd-manual.service` is denied and `systemctl start uupd-manual.service` requires authentication
- [ ] On your admin account: `podman --version` works, `rpm-ostree status` shows this image, and `bazzite-rollback-helper current` works
- [ ] On your account after the first update: `systemctl status uupd` shows no errors about Distrobox
- [ ] `gsettings set org.gnome.shell development-tools true` has no effect (key locked)
- [ ] Ctrl+Alt+F3…F6: no login prompt
- [ ] The Applications menu shows up in the taskbar (Dash to Panel moves the top bar items into it)
- [ ] When time runs out the screen locks, also with a terminal open; try logging in again outside the allowed time
- [ ] On your admin account: `sudo kid-setup` output shows the filter; `malcontent-client get-app-filter kidname`
- [ ] With sshd enabled (`ujust ssh enable`): the admin account can SSH in, the kid account can't
- [ ] With host app checks in enforcing mode: Mission Center opens and shows processes, Steam starts

## Known limits

- Without [host app checks](#host-app-checks) in enforcing mode, the child
  can still run an AppImage or a standalone binary from Downloads.
- Path entries (like `/usr/bin/lutris` in `blocked-apps.txt`) only **hide**
  programs in GNOME Shell, you can still run them from the terminal so better
  uninstall them. Flatpak fortunately complies
- malcontent isn't a security boundary, a technically skilled user can get around it 😬
- Saving changes in the Parental Controls app may change the app filter that
  `kid-setup` set.  Check with `malcontent-client get-app-filter kidname` and
  re-run `kid-setup` if entries are gone.
- Screen time is only enforced for GNOME logins, any other login (text consoles,
  SSH) isn't covered. Text consoles are switched off by this image. SSH is off
  by default, but if you enable it via `ujust ssh enable`, only admin (wheel)
  accounts can log in. malcontent's PAM module (`malcontent-pam`) could check
  limits for other logins too, but it isn't installed or wired into PAM here
  (TODO)

## Updating the lockdown later

Edit files in the repo, push, wait for the build, and the laptop picks it up at its next
automatic update (or `rpm-ostree upgrade && systemctl reboot`). If an update goes wrong, choose
the previous entry in the boot menu, or run `rpm-ostree rollback` and reboot.
