#!/usr/bin/env bash
set -euo pipefail

root=${1:?usage: remove-bazzite-privileged-helpers.sh IMAGE_ROOT}
root=${root%/}
user_setup="$root/usr/libexec/bazzite-user-setup"

# Keep the rest of Bazzite's per-user setup. Don't leave a pkexec call that
# would prompt at login after its vendor policy is removed.
if [[ -f "$user_setup" ]] && grep -Fq 'bazzite-privileged-user-setup' "$user_setup"; then
    sed -i -E \
        -e '/^# Handle privileged tasks$/d' \
        -e '\|^[[:space:]]*(/usr/bin/)?pkexec[[:space:]]+/usr/libexec/bazzite-privileged-user-setup[[:space:]]+"[$]USER"[[:space:]]*$|d' \
        "$user_setup"
    if grep -Fq 'bazzite-privileged-user-setup' "$user_setup"; then
        echo "ERROR: Bazzite changed its privileged login hook; update the cleanup" >&2
        exit 1
    fi
    bash -n "$user_setup"
fi

rm -f -- \
    "$root/usr/libexec/bazzite-privileged-user-setup" \
    "$root/usr/share/polkit-1/actions/org.bazzite.privileged.user.setup.policy" \
    "$root/usr/share/polkit-1/rules.d/20-privileged-ruser.rules" \
    "$root/usr/libexec/waydroid-container-"{start,stop,restart} \
    "$root/usr/libexec/waydroid-fix-controllers" \
    "$root/usr/share/polkit-1/actions/org.bazzite.waydroid.policy" \
    "$root/usr/share/polkit-1/rules.d/30-waydroid.rules" \
    "$root/usr/bin/waydroid-launcher" \
    "$root/etc/default/waydroid-launcher" \
    "$root/usr/share/applications/waydroid-container-restart.desktop"
