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
dnf5 install -y \
    malcontent-tools \
    malcontent-control \
    gnome-shell-extension-dash-to-panel \
    plymouth-theme-spinner \
    openssh-server \
    jq \
    emacs-nw \
    glib2-devel \
    patch

bash /ctx/install-gnome-screen-time-recovery.sh /ctx

# Remove Distrobox, Toolbox, Lutris, Bazaar
TO_REMOVE=()
for p in distrobox toolbox lutris bazaar waydroid; do
    rpm -q "$p" >/dev/null 2>&1 && TO_REMOVE+=("$p")
done
if (( ${#TO_REMOVE[@]} )); then
    dnf5 remove -y "${TO_REMOVE[@]}"
fi

# also delete the bazaar gnome shell extension
rm -rf /usr/share/gnome-shell/extensions/bazaar-integration@kolunmi.github.io

# waydroid is gone, no point in keeping this one around
rm /usr/share/applications/waydroid-container-restart.desktop

# Safety net: stop the build if anything the update system needs has gone
for p in bootc rpm-ostree podman flatpak gnome-shell gdm; do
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
dconf update

dnf clean all
rm -rf /run/dnf /var/lib/dnf/repos
