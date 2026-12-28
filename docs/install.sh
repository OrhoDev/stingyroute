#!/bin/sh
# StingyRoute installer for macOS, Linux and WSL: curl -fsSL https://orhodev.github.io/stingyroute/install.sh | sh
# Uses your Node.js when it is version 20 or newer. Otherwise it downloads the official one into ~/.stingyroute, checks
# it, and changes nothing else: no sudo, no PATH edits. Then it runs "stingyroute setup", which asks before it does anything.
set -eu

NODE_VERSION=v24.24.0
HOME_DIR="${STINGYROUTE_HOME:-$HOME/.stingyroute}"
PACKAGE="${STINGYROUTE_PACKAGE:-stingyroute@latest}"

fail() { echo "StingyRoute: $1" >&2; exit 1; }

usable_node() {
  command -v node >/dev/null 2>&1 && command -v npx >/dev/null 2>&1 || return 1
  # In WSL these can be the Windows programs, which use Windows settings.
  case "$(command -v node) $(command -v npx)" in *"/mnt/"[a-z]/*) return 1 ;; esac
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
  [ "$major" -ge 20 ] 2>/dev/null
}

checksum() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  else shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

install_node() {
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) build=darwin-arm64; sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    Darwin-x86_64) build=darwin-x64; sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    Linux-aarch64 | Linux-arm64) build=linux-arm64; sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    Linux-x86_64) build=linux-x64; sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    *) fail "there is no ready-made Node.js for this computer. Install Node.js 20 or newer from https://nodejs.org/, then run: npx stingyroute" ;;
  esac
  node_dir="$HOME_DIR/node-$NODE_VERSION"
  if ! "$node_dir/bin/node" -v >/dev/null 2>&1; then
    echo "Node.js 20 or newer was not found. Downloading it into $HOME_DIR (about 50 MB)..."
    mkdir -p "$HOME_DIR"
    chmod 700 "$HOME_DIR"
    tmp=$(mktemp -d "$HOME_DIR/download-XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-$build.tar.gz" -o "$tmp/node.tar.gz" || fail "the download failed. Check your connection and run this again."
    [ "$(checksum "$tmp/node.tar.gz")" = "$sum" ] || fail "the download does not match Node.js's checksum, so it was not used."
    tar -xzf "$tmp/node.tar.gz" -C "$tmp"
    "$tmp/node-$NODE_VERSION-$build/bin/node" -v >/dev/null 2>&1 || fail "Node.js does not run on this system. Install Node.js 20 or newer your usual way, then run: npx stingyroute"
    [ ! -e "$node_dir" ] || mv "$node_dir" "$tmp/broken"
    mv "$tmp/node-$NODE_VERSION-$build" "$node_dir"
  fi
  # Without Node.js on PATH there is no npx, so later commands go through this file.
  cat > "$HOME_DIR/stingyroute" <<EOF
#!/bin/sh
here=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
export PATH="\$here/node-$NODE_VERSION/bin:\$PATH" STINGYROUTE_SELF="$SELF" npm_config_update_notifier=false
exec npx -y stingyroute@latest "\$@"
EOF
  chmod 755 "$HOME_DIR/stingyroute"
  export PATH="$node_dir/bin:$PATH" STINGYROUTE_SELF="$SELF"
}

# Everything runs from here, so that a download cut off halfway does nothing.
main() {
  if [ -n "${STINGYROUTE_HOME:-}" ]; then SELF="$HOME_DIR/stingyroute"; else SELF="~/.stingyroute/stingyroute"; fi
  usable_node || install_node
  cd "$HOME"
  export npm_config_update_notifier=false
  # The script itself arrives on stdin, so the question is asked on the terminal.
  if (: </dev/tty) 2>/dev/null; then npx -y --package="$PACKAGE" stingyroute setup "$@" </dev/tty
  else npx -y --package="$PACKAGE" stingyroute setup "$@" </dev/null
  fi
}

main "$@"
