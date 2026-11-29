#!/bin/bash
# Run the platform test against a real, unlocked keyring (libsecret through gnome-keyring).
# Use inside a D-Bus session:   dbus-run-session -- tools/ci/keyring-run.sh
# Needs the packages gnome-keyring, dbus-x11 and libsecret-1-0. The keyring is new and empty,
# unlocked with a throwaway password, and gone when the D-Bus session ends.
set -euo pipefail
eval "$(printf 'throwaway-test-keyring' | gnome-keyring-daemon --unlock --components=secrets | sed 's/^/export /')"
sleep 1
export ANNE_EXPECT_KEYCHAIN=real ANNE_PASSWORD_STORE=gnome-libsecret
exec xvfb-run -a node tools/smoke-platform.ts
