# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: Apache-2.0

FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive

# Install Node.js 20 from NodeSource, Firefox from Mozilla APT repo (not snap),
# and all runtime dependencies
RUN apt-get update && \
    apt-get install -y curl ca-certificates gnupg software-properties-common && \
    # Node.js 20 via NodeSource
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && \
    # Firefox from Mozilla APT repo (snap does not work in Docker)
    install -d -m 0755 /etc/apt/keyrings && \
    curl -fsSL https://packages.mozilla.org/apt/repo-signing-key.gpg | \
        gpg --dearmor -o /etc/apt/keyrings/packages.mozilla.org.gpg && \
    echo "deb [signed-by=/etc/apt/keyrings/packages.mozilla.org.gpg] https://packages.mozilla.org/apt mozilla main" \
        > /etc/apt/sources.list.d/mozilla.list && \
    printf 'Package: *\nPin: origin packages.mozilla.org\nPin-Priority: 1000\n' \
        > /etc/apt/preferences.d/mozilla && \
    apt-get update && \
    apt-get install -y \
        nodejs \
        firefox \
        pulseaudio \
        xvfb \
        ffmpeg \
        xdotool \
        unzip && \
    apt-get clean && rm -rf /var/lib/apt/lists/*

# Pre-bake Firefox profile with preferences
RUN firefox --headless --no-remote --new-instance --createprofile "recording /opt/firefox-profile" 2>/dev/null; \
    printf '%s\n' \
      'user_pref("media.autoplay.default", 0);' \
      'user_pref("media.autoplay.enabled.user-gestures-needed", false);' \
      'user_pref("media.navigator.permission.disabled", true);' \
      'user_pref("media.gmp-gmpopenh264.abi", "x86_64-gcc3");' \
      'user_pref("media.gmp-gmpopenh264.lastUpdate", 1571534329);' \
      'user_pref("media.gmp-gmpopenh264.version", "1.8.1.1");' \
      'user_pref("doh-rollout.doorhanger-shown", true);' \
      'user_pref("media.setsinkid.enabled", true);' \
      >> /opt/firefox-profile/prefs.js

# Pre-bake OpenH264 codec (avoids runtime download from ciscobinary.openh264.org)
RUN mkdir -p /opt/firefox-profile/gmp-gmpopenh264/1.8.1.1 && \
    cd /opt/firefox-profile/gmp-gmpopenh264/1.8.1.1 && \
    curl -sO http://ciscobinary.openh264.org/openh264-linux64-2e1774ab6dc6c43debb0b5b628bdf122a391d521.zip && \
    unzip openh264-linux64-2e1774ab6dc6c43debb0b5b628bdf122a391d521.zip && \
    rm -f openh264-linux64-2e1774ab6dc6c43debb0b5b628bdf122a391d521.zip

COPY /recording /recording
WORKDIR /recording
RUN npm ci && chmod +x /recording/run.sh

ENTRYPOINT ["/recording/run.sh"]
