FROM node:24-bookworm-slim

# The USB inventory (build/poki-native --list-usb) talks to /var/run/usbmuxd itself; no Python is needed.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV POKI_MCP_STATE_DIR=/state
EXPOSE 47825
