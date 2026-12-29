#!/bin/sh
# The backup directory is on a separate volume. Publish the archive last.
set -eu
data=${1:-/data}
backup=${2:-/backup}
name="finale-data-$(date -u +%Y%m%dT%H%M%SZ).tgz"
mkdir -p "$backup"
stage=$(mktemp -d "$backup/.stage.XXXXXX")
trap 'rm -rf "$stage"' EXIT
test -s "$data/workspace.json"
find "$data" -type l -print > "$stage/links"
test ! -s "$stage/links"
cp "$data/workspace.json" "$stage/before"
tar -czf "$stage/$name" --exclude='*.incoming' --exclude='*.tmp' --exclude='workspace.json.lock' -C "$data" .
mkdir "$stage/files"
tar -xzf "$stage/$name" -C "$stage/files"
cmp "$stage/before" "$stage/files/workspace.json"
cmp "$stage/before" "$data/workspace.json"
(
  cd "$stage/files"
  find . -type f -print > "$stage/list"
  LC_ALL=C sort "$stage/list" > "$stage/sorted"
  while IFS= read -r file; do sha256sum "$file"; done < "$stage/sorted" > "$stage/$name.files.sha256"
  sha256sum -c "$stage/$name.files.sha256" >/dev/null
)
sum=$(sha256sum "$stage/$name")
printf '%s  /backup/%s\n' "${sum%% *}" "$name" > "$stage/$name.sha256"
mv "$stage/$name.files.sha256" "$stage/$name.sha256" "$backup/"
mv "$stage/$name" "$backup/"
echo "wrote $backup/$name"
