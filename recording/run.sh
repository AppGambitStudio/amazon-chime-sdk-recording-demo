#!/bin/bash

# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

set -xeo pipefail

BROWSER_URL="${MEETING_URL}&record=true"
SCREEN_WIDTH=${RECORDING_SCREEN_WIDTH:-'1280'}
SCREEN_HEIGHT=${RECORDING_SCREEN_HEIGHT:-'720'}
SCREEN_RESOLUTION=${SCREEN_WIDTH}x${SCREEN_HEIGHT}
COLOR_DEPTH=24
X_SERVER_NUM=1
S3_BUCKET_NAME=${RECORDING_ARTIFACTS_BUCKET}

FIREFOX_PID=""
NODE_PID=""

cleanup() {
    echo "[run.sh] received signal, cleaning up..."
    if [ -n "$FIREFOX_PID" ]; then
        kill -TERM "$FIREFOX_PID" 2>/dev/null || true
    fi
    # Node process handles its own SIGTERM via record.js signal handlers
    if [ -n "$NODE_PID" ]; then
        kill -TERM "$NODE_PID" 2>/dev/null || true
        wait "$NODE_PID" 2>/dev/null || true
    fi
}
trap cleanup SIGTERM SIGINT

# Start PulseAudio server so Firefox will have somewhere to which to send audio
pulseaudio -D --exit-idle-time=-1
pactl load-module module-virtual-sink sink_name=v1  # Load a virtual sink as `v1`
pactl set-default-sink v1  # Set the `v1` as the default sink device
pactl set-default-source v1.monitor  # Set the monitor of the v1 sink to be the default source

# Start X11 virtual framebuffer so Firefox will have somewhere to draw
Xvfb :${X_SERVER_NUM} -ac -screen 0 ${SCREEN_RESOLUTION}x${COLOR_DEPTH} > /dev/null 2>&1 &
export DISPLAY=:${X_SERVER_NUM}.0
sleep 0.5  # Ensure this has started before moving on

# Start Firefox browser and point it at the URL we want to capture
# NB: The `--width` and `--height` arguments have to be very early in the
# argument list or else only a white screen will result in the capture.
firefox \
  -profile /opt/firefox-profile \
  --width ${SCREEN_WIDTH} \
  --height ${SCREEN_HEIGHT} \
  --new-instance \
  --first-startup \
  --foreground \
  --kiosk \
  --ssb ${BROWSER_URL} \
  &
FIREFOX_PID=$!
sleep 0.5  # Ensure this has started before moving on
xdotool mousemove 1 1 click 1  # Move mouse out of the way so it doesn't trigger the "pause" overlay on the video tile

node /recording/record.js ${S3_BUCKET_NAME} ${SCREEN_WIDTH} ${SCREEN_HEIGHT} &
NODE_PID=$!
wait $NODE_PID
