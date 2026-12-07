#!/usr/bin/env bash
# Build the single-file installer: dist/data-catalog-installer-<version>.run
#   scripts/build_installer.sh            # small (~1 MB): downloads XAMPP and ClickHouse during install
#   scripts/build_installer.sh --bundle   # offline (~900 MB): XAMPP and ClickHouse packages included
# On the server:  sudo bash data-catalog-installer-<version>.run [installer options]
set -euo pipefail
cd "$(dirname "$0")/.."
BUNDLE=0; [[ "${1:-}" == --bundle ]] && BUNDLE=1
VER=$(cat VERSION)
CH_VERSION=$(grep -m1 '^CH_VERSION=' install.sh | cut -d= -f2)
XAMPP_VERSION=$(grep -m1 '^XAMPP_VERSION=' install.sh | cut -d= -f2); XAMPP_FILE="xampp-linux-x64-${XAMPP_VERSION}-0-installer.run"
XAMPP_SHA256=$(grep -m1 '^XAMPP_SHA256=' install.sh | cut -d= -f2)
mkdir -p dist vendor-downloads
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
pkg="$work/data-catalog-$VER"; mkdir -p "$pkg"
rsync -a --exclude '.git/' --exclude '/.env' --exclude '/venv/' --exclude '/dist/' --exclude '/vendor-downloads/' \
  --exclude '__pycache__/' --exclude 'node_modules/' --exclude '/tests/e2e/shots/' ./ "$pkg/"
suffix=""
if [[ $BUNDLE == 1 ]]; then
  suffix="-offline"; mkdir -p "$pkg/vendor"
  for p in clickhouse-common-static clickhouse-server clickhouse-client; do
    f="$p-$CH_VERSION-amd64.tgz"; base="https://github.com/ClickHouse/ClickHouse/releases/download/v$CH_VERSION-lts"
    [[ -f "vendor-downloads/$f" ]] || curl -fsSL --retry 4 -o "vendor-downloads/$f" "$base/$f"
    [[ -f "vendor-downloads/$f.sha512" ]] || curl -fsSL --retry 4 -o "vendor-downloads/$f.sha512" "$base/$f.sha512"
    (cd vendor-downloads && sha512sum -c --status "$f.sha512") || { echo "checksum mismatch: $f" >&2; exit 1; }
    cp "vendor-downloads/$f" "vendor-downloads/$f.sha512" "$pkg/vendor/"
  done
  if [[ ! -f "vendor-downloads/$XAMPP_FILE" ]]; then
    curl -fsSL --retry 4 -o "vendor-downloads/$XAMPP_FILE" \
      "https://sourceforge.net/projects/xampp/files/XAMPP%20Linux/${XAMPP_VERSION}/${XAMPP_FILE}/download"
  fi
  echo "$XAMPP_SHA256  vendor-downloads/$XAMPP_FILE" | sha256sum -c --status || { echo "checksum mismatch: $XAMPP_FILE" >&2; exit 1; }
  cp "vendor-downloads/$XAMPP_FILE" "$pkg/vendor/"
fi
tar -C "$work" -czf "$work/payload.tgz" "data-catalog-$VER"
sum=$(sha256sum "$work/payload.tgz" | cut -d' ' -f1)
out="dist/data-catalog-installer-$VER$suffix.run"
cat >"$out" <<EOF
#!/usr/bin/env bash
# Data Catalog Portal $VER: self-extracting installer. Run:  sudo bash $(basename "$out") [--help]
set -euo pipefail
PAYLOAD_SHA256=$sum
EOF
cat >>"$out" <<'EOF'
[[ $EUID -eq 0 ]] || { echo "Please run as root: sudo bash $0 $*" >&2; exit 1; }
for c in tar gzip sha256sum awk; do command -v "$c" >/dev/null || { echo "missing required tool: $c" >&2; exit 1; }; done
dir=$(mktemp -d /tmp/data-catalog-installer.XXXXXX); trap 'rm -rf "$dir"' EXIT
line=$(awk '/^__ARCHIVE_BELOW__$/ {print NR + 1; exit 0}' "$0")
tail -n +"$line" "$0" >"$dir/payload.tgz"
echo "$PAYLOAD_SHA256  $dir/payload.tgz" | sha256sum -c --status || { echo "This installer file is corrupt (checksum mismatch). Download it again." >&2; exit 1; }
tar -xzf "$dir/payload.tgz" -C "$dir"; rm -f "$dir/payload.tgz"
src=$(echo "$dir"/data-catalog-*)
args=("$@")
[[ -d "$src/vendor" ]] && args=(--offline-dir "$src/vendor" "${args[@]}")
set +e; bash "$src/install.sh" ${args[@]+"${args[@]}"}; rc=$?
exit $rc
__ARCHIVE_BELOW__
EOF
cat "$work/payload.tgz" >>"$out"
chmod +x "$out"
echo "built $out ($(du -h "$out" | cut -f1), payload sha256 $sum)"
