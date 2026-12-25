"""Advisory locks released when the owning file descriptor closes."""
import os
import stat

if os.name != "nt":
    from fcntl import LOCK_EX, LOCK_NB, LOCK_SH, LOCK_UN, flock
else:
    import ctypes
    from ctypes import wintypes
    import msvcrt

    LOCK_EX, LOCK_NB, LOCK_SH, LOCK_UN = 1, 2, 4, 8
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)

    class Overlapped(ctypes.Structure):
        _fields_ = [("internal", ctypes.c_size_t), ("high", ctypes.c_size_t),
                    ("offset", wintypes.DWORD), ("offset_high", wintypes.DWORD),
                    ("event", wintypes.HANDLE)]

    def flock(file, operation):
        fd = file if isinstance(file, int) else file.fileno()
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(fd))
        # Keep mandatory Windows byte locks outside the metadata being read or written.
        region = Overlapped(offset_high=1)
        if operation == LOCK_UN:
            success = kernel.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(region))
        else:
            flags = (2 if operation & LOCK_EX else 0) | (1 if operation & LOCK_NB else 0)
            success = kernel.LockFileEx(handle, flags, 0, 1, 0, ctypes.byref(region))
        if not success:
            error = ctypes.get_last_error()
            if error == 33:
                raise BlockingIOError("File lock is busy")
            raise ctypes.WinError(error)


def private(info):
    """Check private POSIX modes or Windows account storage without reparse points."""
    if os.name == "nt":
        return not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
    return info.st_uid == os.getuid() and not info.st_mode & 0o077


def open_file(path, flags, mode=0o600):
    if os.name == "nt":
        flags |= os.O_BINARY
        try:
            if not private(os.lstat(path)):
                raise PermissionError("Refusing a reparse point.")
        except FileNotFoundError:
            pass
    return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0), mode)


if os.name == "nt":
    # Scheduler metadata descriptors are private to each caller. All metadata
    # updates run under the queue guard and use explicit offsets.
    def pread(fd, size, offset):
        os.lseek(fd, offset, os.SEEK_SET)
        return os.read(fd, size)

    def pwrite(fd, data, offset):
        os.lseek(fd, offset, os.SEEK_SET)
        return os.write(fd, data)
else:
    from os import pread, pwrite
