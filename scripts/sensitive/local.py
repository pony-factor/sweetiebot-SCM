"""Launch native sensitive-content detectors without network access on macOS."""

import sys

OFFLINE_PROFILE = '(version 1)(allow default)(deny network*)'


def detector_command(args):
    if sys.platform == 'darwin':
        return ['/usr/bin/sandbox-exec', '-p', OFFLINE_PROFILE, *args]
    return args
