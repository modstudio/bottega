// concern: remote authorized_keys transaction protocol
/** The caller owns the SSH transport. The remote shell owns the lock and rollback. */

export const keyLockWaitSeconds = 20

export const keyFileScript = String.raw`
set -eu
umask 077
[ "$(id -un)" = "$1" ] || { echo 'SSH login does not match requested user' >&2; exit 1; }
dir="$HOME/.ssh"
file="$dir/authorized_keys"
[ ! -L "$dir" ] || { printf 'unsafe SSH directory: %s is a symlink\n' "$dir" >&2; exit 1; }
mkdir -p "$dir"
work="$dir/.authorized_keys.lock"
remaining=$4
while ! mkdir_error=$(mkdir "$work" 2>&1); do
  if [ ! -d "$work" ]; then
    # The previous owner may have released the lock since mkdir failed.
    if mkdir "$work" 2>/dev/null; then break; fi
    if [ ! -d "$work" ]; then
      printf '%s\n' "$mkdir_error" >&2
      exit 1
    fi
  fi
  if [ "$remaining" -eq 0 ]; then
    if [ -f "$work/original" ]; then
      printf 'authorized_keys is locked at %s. The original file inside holds the previous bytes. Check that no SSH key write is running before removing the lock.\n' "$work" >&2
    else
      printf 'authorized_keys is locked at %s. This is a fresh lock without an original file. Check that no SSH key write is running before removing the lock.\n' "$work" >&2
    fi
    exit 1
  fi
  sleep 1
  remaining=$((remaining - 1))
done
rollback=no
keep=no
watch=
restore_file() {
  if [ "$present" = yes ]; then mv -f "$work/original" "$file"
  else rm -f "$file"
  fi
}
cleanup() {
  if [ -n "$watch" ]; then kill "$watch" 2>/dev/null || :; fi
  if [ "$rollback" = yes ] && [ "$keep" = no ]; then
    restore_file
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM PIPE
safe_file() {
  [ ! -L "$file" ] &&
    { [ ! -e "$file" ] ||
      { [ -f "$file" ] && [ -n "$(find "$file" -prune -user "$1" -print)" ]; }; }
}
require_safe_file() {
  safe_file "$1" || { printf 'unsafe authorized_keys file: %s must be a regular file owned by %s and not a symlink\n' "$file" "$1" >&2; exit 1; }
}
require_safe_file "$1"
present=no
if [ -e "$file" ]; then
  present=yes
  metadata=$(ls -din "$file")
  cp -p "$file" "$work/original"
else
  : > "$work/original"
fi
parent=$$
(
  sleep "$2" &
  timer=$!
  trap 'kill "$timer" 2>/dev/null || :; exit' HUP INT TERM
  wait "$timer"
  kill -TERM "$parent" 2>/dev/null || :
) </dev/null >/dev/null 2>&1 &
watch=$!
show() {
  base64 < "$1" | tr -d '\n'
  printf '\n'
}
printf 'snapshot\n'
show "$work/original"
IFS= read -r action
[ "$action" != restore ] || exit 0
[ "$action" = apply ] || exit 1
IFS= read -r payload
require_safe_file "$1"
if [ "$present" = yes ]; then
  { [ "$(ls -din "$file")" = "$metadata" ] && cmp -s "$work/original" "$file"; } || { echo 'authorized_keys changed' >&2; exit 1; }
elif [ -e "$file" ]; then
  echo 'authorized_keys appeared during the transaction' >&2
  exit 1
fi
cp -p "$work/original" "$work/next"
if base64 -d </dev/null >/dev/null 2>&1; then decode=-d
else decode=-D
fi
printf '%s' "$payload" | base64 "$decode" > "$work/next"
if [ "$present" = yes ]; then
  backup="$file.$3-backup"
  if [ ! -e "$backup" ]; then
    cp -p "$work/original" "$work/backup"
    ln "$work/backup" "$backup"
  fi
fi
rollback=yes
mv -f "$work/next" "$file"
printf 'applied\n'
show "$file"
IFS= read -r action
if [ "$action" = retain-removal ]; then
  keep=yes
  printf 'removal-retained\n'
  IFS= read -r action
fi
case "$action" in
  commit) keep=yes ;;
  restore) if [ "$keep" = yes ]; then restore_file; fi ;;
  *) exit 1 ;;
esac
`
