#!/bin/sh
# Stands in for backend/notify.sh in the backend tests: it records what the plugin passed and answers from files that
# the test wrote, so no network is involved. Files live in ../stub next to the staged plugin:
#   facts            what `notify.sh facts` prints (a default is used when the file is missing)
#   replies/<n>      the answer to the n-th send: exit code, HTTP status (may be empty), then the body; the code
#                    `hang` makes the call run until the host stops it, and `held` (then the exit code and the rest
#                    on the next lines) makes it wait for the file `release` before it answers
#   replies/default  the answer when there is no file for the number
#   calls/<n>/       what the n-th send was given: url, body, type, rc, and `argv` (the arguments)
#   count            how many sends there were
dir=$(dirname "$0")/../stub

if [ "$1" = facts ]; then
  if [ -f "$dir/facts" ]; then
    cat "$dir/facts"
  else
    printf 'uptime=100000\nboot=boot-one\nhostname=test-device\nwget=wget-ssl\n'
  fi

  exit 0
fi

read -r count <"$dir/count" 2>/dev/null || count=0
count=$((count + 1))

call=$dir/calls/$count
mkdir -p "$call"
printf '%s' "$NOTIFY_URL" >"$call/url"
printf '%s' "$NOTIFY_BODY" >"$call/body"
printf '%s' "$NOTIFY_TYPE" >"$call/type"
printf '%s' "$NOTIFY_RC" >"$call/rc"
printf '%s' "$*" >"$call/argv"

# The count comes last: a test that sees it can read everything the call recorded.
printf '%s\n' "$count" >"$dir/count"

reply=$dir/replies/$count
[ -f "$reply" ] || reply=$dir/replies/default

if [ ! -f "$reply" ]; then
  printf '{"ok":true}'
  printf 'http 200\n' >&2
  exit 0
fi

{
  read -r code

  if [ "$code" = held ]; then
    while [ ! -f "$dir/release" ]; do sleep 0.05; done

    read -r code
  fi

  read -r http

  [ "$code" = hang ] && exec sleep 600

  [ -z "$http" ] || printf 'http %s\n' "$http" >&2

  cat
} <"$reply"

exit "${code:-0}"
