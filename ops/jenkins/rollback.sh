#!/bin/sh
set -eu
exec python3.13 -I "$(dirname "$0")/switch.py" rollback "$@"
