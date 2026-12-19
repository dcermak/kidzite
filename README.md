# kidzite: a locked-down Bazzite GNOME

A Bazzite for a kid that would just play forever and needs guardrails.

## What's in the image

| Piece | Where | Effect |
|---|---|---|
| `malcontent-tools`, `malcontent-control` | Fedora packages | `malcontent-client` CLI + Parental Controls app |
| Dash to Panel, Applications Menu | Fedora packages, in `/usr/share/gnome-shell/extensions` | KDE-style taskbar and category menu, protected from deletion |
| dconf database `kid` | `/etc/dconf/db/kid.d/` | Lockdown for **child accounts only** (see below) |
| `kid-setup` | `/usr/bin/kid-setup` | Applies everything per-user on the laptop |
| Default block list | `/usr/share/kidlock/blocked-apps.txt` | Flatseal, Warehouse, Extension Manager, DistroShelf, etc |
| Removed packages | `build_files/build.sh` | Distrobox, Toolbox, Lutris, Bazaar. The build stops if bootc, rpm-ostree, Podman or Flatpak go missing |
| Podman admin-only | `build_files/build.sh` | `/usr/bin/podman` runs only for root and the `wheel` group |
| No text consoles | `/usr/lib/systemd/logind.conf.d/50-kidlock-no-vt.conf` | No VT login prompt, would bypass macontent |
| SSH admin-only | `/etc/ssh/sshd_config.d/50-kidlock.conf` + `kid-setup` | `AllowGroups wheel` denies every standard account, `kid-setup` adds a per-kid `DenyUsers` entry |
| Signature policy | `/etc/containers/policy.json`, `registries.d/kidzite.yaml`, `/etc/pki/containers/kidzite.pub` | Laptop only accepts updates signed with the repo key |

**Child-only lockdown (dconf `kid` database):**
- Locked: only these extensions load: Dash to Panel, Applications Menu,
  AppIndicator, Bazaar integration
- Locked: no installing extensions & no Looking Glass developer console
- Starting taskbar pins: Firefox, Steam, Bazaar, Files (the child can change them)

The admin account is untouched: `kid-setup` gives only the child's uid the `kid` database,
through dconf's per-user profile `/run/dconf/user/<uid>`.

## Post Bazzite install steps

- the kid's account
- the app filter and screen-time limits via `kid-setup`
- firmware password, USB boot off
- Steam Family settings, DNS filtering on your router (optional)

### Create and lock the child account

1. Settings > System > Users > Add User > **Standard**. Set a password.
2. Run one of:

```
sudo kid-setup kidname                            # lockdown only; screen time left as it is
sudo kid-setup kidname --daily-limit 120          # 2 hours per day
sudo kid-setup kidname --schedule 15:00-19:30     # only between these times (same day)
sudo kid-setup kidname --no-limit                 # remove the screen-time limit
```

Running `kid-setup` without a limit flag never changes screen time, so limits
you set in the Parental Controls app survive. `malcontent` sets one kind of
limit at a time. For a daily limit **and** a bedtime together, or a schedule
past midnight, use the Parental Controls app (Screen Time page) instead

3. Have the child log out and in again.

To block more apps, put extra lines in `/etc/kidlock/blocked-apps.txt` and run
`kid-setup` again. Every run replaces the whole filter, so this file is the
single source of truth.

### BIOS

BIOS/UEFI admin password, booting from USB off

### Test as the child

- [ ] Flatseal, Warehouse, Extension Manager don't appear in search or the menu
- [ ] In the terminal, `flatpak run com.github.tchx84.Flatseal` is refused
- [ ] In the terminal, `flatpak install --user flathub <any app>` is refused
- [ ] Bazaar refuses to install anything
- [ ] In the terminal, `sudo -v` fails (not an admin)
- [ ] `distrobox` isn't found; `podman` gives "Permission denied"
- [ ] `brew install hello` fails with a permissions error (Homebrew belongs to your admin account)
- [ ] On your admin account: `podman --version` works, and `rpm-ostree status` shows this image
- [ ] On your account after the first update: `systemctl status uupd` shows no errors about Distrobox
- [ ] `gsettings set org.gnome.shell development-tools true` has no effect (key locked)
- [ ] Ctrl+Alt+F3…F6: no login prompt
- [ ] The Applications menu shows up in the taskbar (Dash to Panel moves the top bar items into it)
- [ ] When time runs out the screen locks, also with a terminal open; try logging in again outside the allowed time
- [ ] On your admin account: `sudo kid-setup` output shows the filter; `malcontent-client get-app-filter kidname`
- [ ] With sshd enabled (`ujust ssh enable`): the admin account can SSH in, the kid account can't

## Known limits

- With the terminal allowed, "can't install software" becomes "can't install
  software by accident". Distrobox is removed and Podman is admin-only, but the
  child can still download a program (an AppImage, a single-file binary) into
  their home folder and run it
- Homebrew: Bazzite gives `/home/linuxbrew` to UID 1000, normally your admin
  account. The child can run tools you installed with brew, but can't install
  new ones. `kid-setup` refuses to run if the child's account has UID 1000 or
  owns the Homebrew folder (as there's nothing we can do)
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
