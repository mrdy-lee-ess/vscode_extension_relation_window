"""Read GCC invocations only below the PID supplied by the active build session."""
import ctypes as C
import os
import select
import sys
import time

api = C.CDLL('/usr/lib/libproc.dylib')
pids = (C.c_int * 512)()
name = C.create_string_buffer(4096)
seen = set()
retry_parent = {}


def compilers(root):
    pending = [root]
    visited = set()
    while pending and len(visited) < 512:
        parent = pending.pop()
        if parent in visited:
            continue
        visited.add(parent)
        size = api.proc_listchildpids(parent, pids, C.sizeof(pids))
        for pid in pids[:max(0, size)]:
            if pid <= 0 or pid in seen or not api.proc_pidpath(pid, name, len(name)):
                continue
            exe = os.path.basename(name.value)
            if exe == b'gcc' or exe.endswith(b'-gcc'):
                if retry_parent.get(pid, parent) == parent:
                    yield pid, parent
            elif exe in (b'make', b'gmake', b'gnumake', b'cmake', b'ninja', b'sh', b'bash', b'zsh', b'dash', b'env'):
                pending.append(pid)


def launch(pid, parent):
    # One PID lets macOS ps query it directly. A multi-PID ps can outlive
    # the shortest jobs. Keep the pipes separate even for long command lines.
    read, write = os.pipe()
    try:
        child = os.posix_spawn('/bin/ps', ['ps', '-ww', '-p', str(pid), '-o', 'pid=,ppid=,command='],
                               os.environ, file_actions=[(os.POSIX_SPAWN_DUP2, write, 1)])
    except OSError:
        os.close(read)
        return
    finally:
        os.close(write)
    pending[read] = (child, pid, parent, time.monotonic() + 0.5, bytearray())
    seen.add(pid)


def receive(fd, expired):
    child, pid, parent, _, data = pending[fd]
    if not expired:
        chunk = os.read(fd, 65536)
        if chunk:
            if len(data) <= 65536:
                data.extend(chunk)
            return
    else:
        os.kill(child, 9)
    del pending[fd]
    os.close(fd)
    _, status = os.waitpid(child, 0)
    if expired or len(data) > 65536 or (data and data.count(b'\n') != 1):
        return
    fields = data.split(None, 2)
    if fields and fields[:2] != [str(pid).encode(), str(parent).encode()]:
        return
    if not status and len(fields) == 3 and b' -o ' in fields[2]:
        sys.stdout.buffer.write(fields[0] + b' ' + fields[2])
        sys.stdout.buffer.flush()
    elif pid not in retry_parent:
        # A first ps can return just the executable. Retry once only if the
        # next live tree walk still sees this compiler under the same parent.
        retry_parent[pid] = parent
        seen.discard(pid)


# No process inspection before the VS Code build session supplies its PID.
pending = {}
if select.select([sys.stdin], [], [], 15)[0]:
    line = sys.stdin.readline().strip()
    if line.isdecimal() and int(line) > 0:
        root = int(line)
        end = time.monotonic() + 20
        print('ready', flush=True)
        active = True
        while active or pending:
            # After shell exit only drain lookups that were already in flight.
            if active and (time.monotonic() >= end or len(seen) + len(retry_parent) >= 10000 or select.select([sys.stdin], [], [], 0)[0]):
                active = False
            if active and len(pending) < 8:
                for pid, parent in compilers(root):
                    launch(pid, parent)
                    if len(pending) >= 8 or len(seen) + len(retry_parent) >= 10000:
                        break
            ready = select.select(list(pending) + ([sys.stdin] if active else []), [], [], 0.001)[0]
            if sys.stdin in ready:
                active = False
            for fd, (_, _, _, deadline, _) in list(pending.items()):
                expired = time.monotonic() >= deadline
                if fd in ready or expired:
                    receive(fd, expired)
