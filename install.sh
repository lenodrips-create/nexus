#!/bin/bash
# Nexus AI — install entry point.
#   chmod +x install.sh
#   ./install.sh
exec /bin/bash "$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scripts/install.sh" "$@"
