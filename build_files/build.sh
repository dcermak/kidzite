#!/bin/bash
set -ouex pipefail

# Load build parameters from the image template environment file
ENV_FILE="${IMAGE_ENV_FILE:-/ctx/image-template.env}"
if [[ ! -f "$ENV_FILE" ]]; then
    echo "ERROR: env file not found: $ENV_FILE" >&2
    exit 1
fi
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${IMAGE_NAME:?IMAGE_NAME must be set in $ENV_FILE}"
: "${REPO_ORGANIZATION:?REPO_ORGANIZATION must be set in $ENV_FILE}"
IMAGE_REPO="ghcr.io/${REPO_ORGANIZATION,,}/${IMAGE_NAME,,}"

# Overlay our files onto the image
cp -avf /ctx/system_files/. /

# Packages:
#    malcontent-tools   -> /usr/bin/malcontent-client (used by kid-setup)
#    malcontent-control -> the Parental Controls app (no-op if already installed)
#    dash-to-panel      -> KDE-style bottom taskbar (Fedora package, UUID dash-to-panel@jderose9.github.com)
#    jq                 -> used below to edit policy.json
#    openssh-server     -> needed for the sshd_config.d lockdown drop-ins;
#                          part of the Fedora Silverblue base, installed
#                          anyway in case the base image ever drops it
#    emacs-nw           -> I want the editor I like
#    fapolicyd          -> optional host app checks for enrolled accounts
#    google-noto-sans-mono-cjk-vf-fonts -> half-width katakana for the GDM matrix extension
dnf5 install -y \
    malcontent-tools \
    malcontent-control \
    gnome-shell-extension-dash-to-panel \
    google-noto-sans-mono-cjk-vf-fonts \
    plymouth-theme-spinner \
    openssh-server \
    jq \
    emacs-nw \
    glib2-devel \
    patch \
    fapolicyd \
    fapolicyd-selinux \
    nvtop

bash /ctx/install-gnome-screen-time-patches.sh /ctx

# Remove unused installers, extra browsers, remote access and admin tools.
TO_REMOVE=()
for p in distrobox toolbox lutris bazaar bazzite-updater python3-pip nodejs-npm \
    waydroid waydroid-selinux waydroid-nvidia lxc lxc-libs lxc-templates lxcfs \
    bazzite-portal bazzite-portal-nightly gnome-search-yafti yafti \
    tailscale epiphany epiphany-runtime gnome-browser-connector \
    btrfs-assistant firewall-config input-remapper webapp-manager gnome-disk-utility \
    cockpit cockpit-bridge cockpit-files cockpit-networkmanager cockpit-podman \
    cockpit-storaged cockpit-system cockpit-ws cockpit-ws-selinux; do
    rpm -q "$p" >/dev/null 2>&1 && TO_REMOVE+=("$p")
done
if (( ${#TO_REMOVE[@]} )); then
    dnf5 remove -y "${TO_REMOVE[@]}"
fi

# Remove the privileged login hook and Waydroid files layered in by Bazzite.
bash /ctx/remove-bazzite-privileged-helpers.sh /

# Remove Bazzite files left behind by removed or unused features.
rm -rf \
    /usr/share/gnome-shell/extensions/bazaar-integration@kolunmi.github.io \
    /usr/share/ublue-os/announcements \
    /usr/share/ublue-os/bazaar \
    /usr/share/yafti
rm -f \
    /etc/skel/.config/autostart/bazzite-portal.desktop \
    /etc/xdg/autostart/bazzite-announcement.desktop \
    /usr/bin/bruh \
    /usr/bin/distroshelf-helper \
    /usr/bin/warehouse-helper \
    /usr/bin/missioncenter-helper \
    /usr/libexec/bazzite-announcement \
    /usr/lib/systemd/system/cockpit.service \
    /usr/share/containers/systemd/cockpit-container.container \
    /{etc,usr/lib}/systemd/system/multi-user.target.wants/{bazzite-libvirtd-setup,incus-workaround}.service \
    /usr/lib/systemd/system/{bazzite-libvirtd-setup,incus-workaround}.service \
    /usr/lib/tmpfiles.d/{bazzite-libvirt,incus-workaround}.conf

# Homebrew comes from the Bazzite base image, not from an RPM. Mask its units
# and remove the payload, shell hooks, menu entries and Brewfiles. An already
# extracted /home/linuxbrew is removed on boot by kidzite-remove-homebrew.service.
systemctl mask \
    brew-setup.service \
    brew-update.service \
    brew-update.timer \
    brew-upgrade.service \
    brew-upgrade.timer
rm -f \
    /usr/share/homebrew.tar.zst \
    /etc/.linuxbrew \
    /etc/profile.d/brew.sh \
    /etc/profile.d/brew-bash-completion.sh \
    /usr/share/fish/vendor_conf.d/ublue-brew.fish \
    /etc/security/limits.d/30-brew-limits.conf \
    /usr/lib/systemd/system-preset/01-homebrew.preset \
    /usr/share/applications/bbrew.desktop \
    /usr/bin/bbrew-helper \
    /usr/share/ublue-os/bbrew.png
rm -rf /usr/share/ublue-os/homebrew

# Fail if removing tools also drops a component the image needs to keep.
for p in bootc rpm-ostree podman flatpak gnome-shell gdm steam fapolicyd fapolicyd-selinux \
    firewalld udisks2 malcontent-tools malcontent-control; do
    if ! rpm -q "$p" >/dev/null 2>&1; then
        echo "ERROR: $p is missing after package removal; check the dnf5 remove output above" >&2
        exit 1
    fi
done

# Podman stays installed, but only root and the wheel (admin) group may run it.
# bootc and rpm-ostree run as root; a Standard account gets "Permission denied".
chgrp wheel /usr/bin/podman
chmod 0750 /usr/bin/podman
systemctl mask podman.socket podman.service

# bazzite-rollback-helper is a plain shell script wrapping rpm-ostree rebase and
# rollback. It comes from the Bazzite base image, not from an RPM. Restrict it to
# the admin group; rpm-ostree itself still requires admin authentication.
if [[ -e /usr/bin/bazzite-rollback-helper ]]; then
    chgrp wheel /usr/bin/bazzite-rollback-helper
    chmod 0750 /usr/bin/bazzite-rollback-helper
fi

# Restrict the Bazzite recipe catalog as well as its launchers: the fish alias
# invokes just with the catalog directly. Keep generic just, ugum, and the
# shared /usr/lib/ujust library available to other tools.
for p in /usr/bin/ujust /usr/bin/ujust-picker /usr/share/ublue-os/justfile /usr/share/ublue-os/just; do
    if [[ -L "$p" ]]; then
        echo "ERROR: refusing to change permissions through unexpected symlink $p" >&2
        exit 1
    fi
    if [[ -e "$p" ]]; then
        chown root:wheel "$p"
        chmod u=rwX,g=rX,o= "$p"
    fi
done

# 3. Signature verification for updates of THIS image.
#    The template's CI signs with cosign in the legacy format; these two files make the
#    laptop check that signature (same pattern Bazzite uses for ghcr.io/ublue-os).
install -Dm0644 /ctx/cosign.pub /etc/pki/containers/kidzite.pub

jq --arg scope "$IMAGE_REPO" \
   '.transports.docker[$scope] = [{"type":"sigstoreSigned","keyPath":"/etc/pki/containers/kidzite.pub","signedIdentity":{"type":"matchRepository"}}]' \
   /etc/containers/policy.json > /tmp/policy.json
install -m0644 /tmp/policy.json /etc/containers/policy.json

cat > /etc/containers/registries.d/kidzite.yaml <<EOF
docker:
  ${IMAGE_REPO}:
    use-sigstore-attachments: true
EOF

# 3.5 BenBox branding.
#     Static assets (GDM logo, About icon, Plymouth theme + watermark) live in
#     system_files/; originals are in assets/ outside the build context.
BRAND_NAME="BenBox"
OS_RELEASE=/usr/lib/os-release

# Display name and icon: GNOME About, GRUB BLS entry titles (new deployments),
# anything else reading os-release. ID/VARIANT_ID stay untouched so
# Bazzite-specific tooling keeps working.
for _key in NAME PRETTY_NAME DEFAULT_HOSTNAME LOGO; do
    case "$_key" in
        DEFAULT_HOSTNAME) _val="benbox" ;;
        LOGO)             _val="distributor-logo-benbox" ;;
        *)                _val="${BRAND_NAME}" ;;
    esac
    if grep -q "^${_key}=" "$OS_RELEASE"; then
        sed -i "s|^${_key}=.*|${_key}=${_val}|" "$OS_RELEASE"
    else
        echo "${_key}=${_val}" >> "$OS_RELEASE"
    fi
done
unset _key _val

# Keep the Bazzite VARIANT_ID, rebrand the human-readable VARIANT only
if grep -q '^VARIANT=' "$OS_RELEASE"; then
    sed -i "s|^VARIANT=.*|VARIANT=\"${BRAND_NAME} (Bazzite GNOME)\"|" "$OS_RELEASE"
fi

# Refresh GTK icon cache for distributor-logo-benbox.png (RPM filetriggers don't run here)
gtk4-update-icon-cache -f -t /usr/share/icons/hicolor

# Plymouth boot splash: benbox.plymouth and watermark.png come from system_files/;
# copy the spinner animation frames without overwriting watermark.png, then
# rebuild the bootc/ostree initramfs.
cp -a --update=none /usr/share/plymouth/themes/spinner/*.png /usr/share/plymouth/themes/benbox/
plymouth-set-default-theme benbox
KVER="$(find /usr/lib/modules -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | head -n1)"
/usr/bin/dracut --no-hostonly --kver "$KVER" --reproducible --add ostree -f "/usr/lib/modules/${KVER}/initramfs.img"
chmod 0600 "/usr/lib/modules/${KVER}/initramfs.img"

# 4. Permissions and compiled dconf databases (Bazzite also runs dconf update at boot)
chmod 0755 /usr/bin/kid-setup
chmod 0755 /usr/libexec/kid-limits
systemctl enable kid-limits.timer

# Fail early if the base image's flatpak is too old for the preinstall service
if ! flatpak preinstall --help >/dev/null 2>&1; then
    echo "ERROR: flatpak does not support 'flatpak preinstall'" >&2
    exit 1
fi
systemctl enable kidzite-flatpak-preinstall.service
systemctl enable kidzite-remove-homebrew.service
dconf update

# 5. Replace the image's host-wide Fedora policy with opt-in per-UID rules.
FAPO_CONF=/etc/fapolicyd/fapolicyd.conf
FAPO_RULES=/etc/fapolicyd/rules.d
rm -f -- "$FAPO_RULES"/*.rules
printf 'allow perm=any all : all\n' > "$FAPO_RULES/95-kidzite-default.rules"

# Preserve Fedora's filesystem list and include the Atomic overlay root.
WATCH_FS=$(awk -F= '/^[[:space:]]*watch_fs[[:space:]]*=/ {gsub(/[[:space:]]/, "", $2); print $2}' "$FAPO_CONF")
[[ "$WATCH_FS" =~ ^[a-zA-Z0-9._-]+(,[a-zA-Z0-9._-]+)*$ ]]
for fs in overlay exfat; do
    [[ ",$WATCH_FS," == *,"$fs",* ]] || WATCH_FS+=,$fs
done
sed -i -E \
    -e "s/^[[:space:]]*watch_fs[[:space:]]*=.*/watch_fs = $WATCH_FS/" \
    -e 's/^[[:space:]]*permissive[[:space:]]*=.*/permissive = 1/' \
    -e 's/^[[:space:]]*allow_filesystem_mark[[:space:]]*=.*/allow_filesystem_mark = 0/' \
    "$FAPO_CONF"
grep -qx 'permissive = 1' "$FAPO_CONF"
# The uid rules are reached only after the trust rules, so every process start
# in the child's session needs a subject lookup. The daemon warns about early
# cache evictions once a session spawns processes in a burst (a crash-looping
# helper or a Steam launch).
for kv in 'subj_cache_size = 4099' 'obj_cache_size = 16381'; do
    key=${kv%% =*}
    if grep -qE "^[[:space:]]*${key}[[:space:]]*=" "$FAPO_CONF"; then
        sed -i -E "s/^[[:space:]]*${key}[[:space:]]*=.*/${kv}/" "$FAPO_CONF"
    else
        printf '%s\n' "$kv" >> "$FAPO_CONF"
    fi
    grep -qx "$kv" "$FAPO_CONF"
done
fapolicyd-cli --check-config
systemctl --root=/ disable fapolicyd.service

# These files are copied or generated by the image build, not owned by RPMs.
rm -f /etc/fapolicyd/trust.d/kidzite
for file in \
    /usr/bin/kid-setup \
    /usr/libexec/kid-limits \
    /usr/share/gnome-shell/extensions/kid-screen-time@kidzite/*.js \
    /usr/share/gnome-shell/extensions/benbox-matrix-gdm@kidzite/*.js \
    /usr/share/kidzite/gnome-shell/timeLimitsManager.js; do
    fapolicyd-cli --file add "$file" --trust-file kidzite
done
chgrp fapolicyd /etc/fapolicyd/trust.d/kidzite "$FAPO_RULES/95-kidzite-default.rules"
chmod 0640 /etc/fapolicyd/trust.d/kidzite "$FAPO_RULES/95-kidzite-default.rules"

# Use the shipped parser on a complete example before compiling the default.
FAPO_EXAMPLE=$(mktemp)
trap 'rm -f -- "$FAPO_EXAMPLE"' EXIT
sed -e 's|@UID@|60001|g' -e 's|@STEAM@|/var/home/example/.local/share/Steam|g' \
    /usr/share/kidlock/fapolicyd.rules.in > "$FAPO_EXAMPLE"
cat "$FAPO_RULES/95-kidzite-default.rules" >> "$FAPO_EXAMPLE"
fapolicyd-cli --check-rules "$FAPO_EXAMPLE"
fagenrules
rm -f -- "$FAPO_EXAMPLE"
trap - EXIT

dnf clean all
rm -rf /run/dnf /var/lib/dnf/repos
