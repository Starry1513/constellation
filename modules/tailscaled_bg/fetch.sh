# get tailscale/tailscaled arm64 binaries into $BIN (bundled copy first, else download on the tablet)
dl() { # url out
  if command -v curl >/dev/null 2>&1 && curl -fsSL --connect-timeout 15 -m 300 -o "$2" "$1"; then return 0; fi
  $BB wget -q -T 30 -O "$2" "$1"
}
fetch_bins() {
  [ -x $BIN/tailscaled ] && [ -x $BIN/tailscale ] && return 0
  if [ -x $MODDIR/bin/tailscaled ]; then
    cp $MODDIR/bin/tailscale $MODDIR/bin/tailscaled $BIN/
  else
    tgz=$(dl "https://pkgs.tailscale.com/stable/?mode=json" - 2>/dev/null | grep -o '"arm64": *"[^"]*tgz"' | head -1 | cut -d'"' -f4)
    [ -n "$tgz" ] || { log "fetch: cannot read latest version (no network yet?)"; return 1; }
    log "fetch: downloading $tgz"
    rm -rf $D/dl; mkdir -p $D/dl
    dl "https://pkgs.tailscale.com/stable/$tgz" $D/dl/ts.tgz || { log "fetch: download failed"; return 1; }
    $BB tar -xzf $D/dl/ts.tgz -C $D/dl || { log "fetch: bad archive"; return 1; }
    cp $D/dl/*/tailscale $D/dl/*/tailscaled $BIN/ && rm -rf $D/dl
  fi
  chmod 755 $BIN/tailscale $BIN/tailscaled
  log "fetch: ready $($BIN/tailscale version 2>/dev/null | head -1)"
}
