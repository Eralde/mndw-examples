#!/bin/sh
# Sends one HTTP POST for the notifications plugin, or prints facts about the device.
#
# Everything private comes in through the environment, never through the arguments, so a process list shows none of it:
#   NOTIFY_URL   the address to post to
#   NOTIFY_BODY  the request body
#   NOTIFY_TYPE  its Content-Type
#   NOTIFY_RC    lines of wget's own settings: secret headers and the proxy
# wget reads the address, the body and the settings from files that only this script's user can read, and the
# directory that holds them is removed when the script ends, however it ends.
#
# Out: the response body on stdout, and `http <code>` on stderr when the server answered. The exit code is wget's:
# 0 sent, 4 network, 5 certificate, 8 the server answered with an error. 90: no temporary directory. 91: no wget
# that can do HTTPS.
#
# `notify.sh facts` prints `uptime=`, `boot=` (the id of this boot), `hostname=` and `wget=`, one per line.
#
# NOTIFY_ROOT and NOTIFY_TMP move the Entware root and the temporary directory; only the tests set them.
root=${NOTIFY_ROOT:-/opt}
tmp=${NOTIFY_TMP:-/tmp}

# The Entware wget-ssl comes first. A plain `wget` in the same place may be BusyBox's, which has no HTTPS and no
# settings file, so it counts only when it says it is GNU Wget.
wget=
wget_name=none

for candidate in "$root/libexec/wget-ssl" "$root/bin/wget"; do
  [ -x "$candidate" ] || continue

  case $("$candidate" --version 2>&1) in
    "GNU Wget"*)
      wget=$candidate
      wget_name=${candidate##*/}
      break
      ;;
  esac
done

# A run that was killed for good (KILL cannot be caught) leaves its directory behind, with the address and the settings
# in it. Only one run is ever active, and the plugin asks for the facts at its start, so they do not wait for a send.
for old in "$tmp"/notifier.*; do
  [ -d "$old" ] && rm -rf "$old"
done

if [ "$1" = facts ]; then
  read -r uptime _ </proc/uptime
  read -r hostname </proc/sys/kernel/hostname
  boot=
  read -r boot 2>/dev/null </proc/sys/kernel/random/boot_id
  printf 'uptime=%s\nboot=%s\nhostname=%s\nwget=%s\n' "$uptime" "$boot" "$hostname" "$wget_name"
  exit 0
fi

[ -n "$wget" ] || exit 91

ca=$root/etc/ssl/certs/ca-certificates.crt

umask 077

dir=$(mktemp -d "$tmp/notifier.XXXXXX") || exit 90

trap 'rm -rf "$dir"' EXIT
trap 'exit 143' HUP INT TERM

printf '%s\n' "$NOTIFY_URL" >"$dir/url"
printf '%s' "$NOTIFY_BODY" >"$dir/body"
printf '%s\n' "$NOTIFY_RC" >"$dir/rc"

# -q keeps the address out of wget's messages and -S still prints the response headers, to a file.
"$wget" --config="$dir/rc" -q -S -O - --content-on-error --timeout=15 --tries=1 --max-redirect=0 \
  --ca-certificate="$ca" --header="Content-Type: $NOTIFY_TYPE" --post-file="$dir/body" -i "$dir/url" 2>"$dir/headers"
code=$?

status=

while IFS= read -r line; do
  line=${line#"${line%%[![:space:]]*}"}

  case $line in
    HTTP/*)
      rest=${line#* }
      status=${rest%% *}
      ;;
  esac
done <"$dir/headers"

[ -z "$status" ] || printf 'http %s\n' "$status" >&2

exit "$code"
