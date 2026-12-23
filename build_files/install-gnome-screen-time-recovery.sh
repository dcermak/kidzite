#!/usr/bin/bash
set -euo pipefail

# Patch the module from the image's own Shell RPM. The GResources drop-in
# overrides this file only and works before any Shell extension is loaded.
ctx=${1:?build context directory required}
resource=/org/gnome/shell/misc/timeLimitsManager.js
overlay=/usr/share/kidzite/gnome-shell/timeLimitsManager.js
root=${DESTDIR:-}
unit_dir="$root/usr/lib/systemd/user"

if [[ ! -f "$unit_dir/org.gnome.Shell@.service" ]]; then
    echo 'GNOME Shell no longer uses the expected systemd user unit' >&2
    exit 1
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
source_file="$scratch/timeLimitsManager.js"
found=false
for lib in "$root"/usr/lib{,64}/gnome-shell/libshell-*.so*; do
    if [[ -f "$lib" ]] && gresource extract "$lib" "$resource" > "$source_file" 2>/dev/null; then
        found=true
        break
    fi
done
if [[ $found != true ]]; then
    echo "Cannot extract $resource from the installed GNOME Shell" >&2
    exit 1
fi

patch --batch --forward --fuzz=0 "$source_file" "$ctx/gnome-screen-time-recovery.patch"
gjs -m "$ctx/test-gnome-screen-time-recovery.mjs" "$source_file"
install -Dm0644 "$source_file" "$root$overlay"
install -d "$unit_dir/org.gnome.Shell@.service.d"
printf '[Service]\nEnvironment="G_RESOURCE_OVERLAYS=%s"\n' "$resource=$overlay" \
    > "$unit_dir/org.gnome.Shell@.service.d/50-kidzite-screen-time-recovery.conf"
