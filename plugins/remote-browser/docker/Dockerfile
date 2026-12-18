#
# Optional self-built controllable Browser Sidecar for the remote-browser plugin.
#
# Every listener is bound to 127.0.0.1 on purpose: the Sidecar shares the LWT
# network namespace (host, or `container:<lwt-id>`), so loopback is the only
# reachable surface. The bridge terminates auth and proxies /web + CDP itself.
#
# Build:
#   docker build -t lwt-remote-browser:local plugins/remote-browser/docker
#
# Debian Bookworm ships native `chromium` deb directly (no snap stub, no PPA GPG keyserver).
ARG BASE_IMAGE=debian:bookworm-slim
FROM ${BASE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    SCREEN_GEOMETRY=1440x900x24 \
    VNC_PORT=5900 \
    NOVNC_PORT=18094 \
    CDP_PORT=18095 \
    CHROME_USER_DATA_DIR=/data/agent-profile

ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY
ARG http_proxy
ARG https_proxy
ARG no_proxy

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      dbus-x11 \
      fonts-noto-cjk \
      novnc \
      tini \
      websockify \
      x11vnc \
      xvfb \
 && ln -sf /usr/share/novnc/vnc.html /usr/share/novnc/index.html \
 && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/remote-browser-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/remote-browser-entrypoint.sh && chmod 0755 /usr/local/bin/remote-browser-entrypoint.sh

EXPOSE 18094 18095

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/remote-browser-entrypoint.sh"]
