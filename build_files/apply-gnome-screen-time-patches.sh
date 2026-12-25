#!/usr/bin/bash
set -euo pipefail

source_file=${1:?unpatched timeLimitsManager.js required}
patch_dir=$(dirname -- "${BASH_SOURCE[0]}")/gnome-screen-time-patches
shopt -s nullglob

for number in 000{1..3}; do
    patches=("$patch_dir/$number"-*.patch)
    if (( ${#patches[@]} != 1 )); then
        echo "Expected one GNOME screen-time patch numbered $number in $patch_dir" >&2
        exit 1
    fi

    # The upstream patches also contain unit tests, which are not in the RPM.
    echo "Applying ${patches[0]##*/}"
    awk '
        /^diff --git / {
            module = ($0 == "diff --git a/js/misc/timeLimitsManager.js b/js/misc/timeLimitsManager.js")
            found = found || module
        }
        module { print }
        END { if (!found) exit 1 }
    ' "${patches[0]}" | patch --batch --forward --fuzz=0 "$source_file"
done
