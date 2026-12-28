#!/bin/sh
set -eu

PLUGIN_NAME="agy-quota-advisor"
REPO_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_NAME}"

if [ "${1:-}" = "--uninstall" ]; then
  if [ -L "${TARGET_DIR}" ]; then
    rm -f "${TARGET_DIR}"
    echo "Removed symlink: ${TARGET_DIR}"
  else
    echo "No symlink found at ${TARGET_DIR}; nothing removed."
  fi
  exit 0
fi

mkdir -p "${HOME}/.gemini/config/plugins"

if [ -L "${TARGET_DIR}" ]; then
  CURRENT=$(readlink "${TARGET_DIR}")
  if [ "${CURRENT}" = "${REPO_DIR}" ]; then
    echo "Already linked: ${TARGET_DIR} -> ${REPO_DIR}"
    exit 0
  fi
  rm -f "${TARGET_DIR}"
elif [ -e "${TARGET_DIR}" ]; then
  echo "Error: ${TARGET_DIR} already exists and is not a symlink." >&2
  exit 1
fi

ln -s "${REPO_DIR}" "${TARGET_DIR}"
echo "Installed ${PLUGIN_NAME}: ${TARGET_DIR} -> ${REPO_DIR}"
echo "Enable it in Antigravity under Customizations / Plugins, then open 'Quota & Cost' from the side pane '+' menu."
