"""Linux only. Keep both descriptors across the entire SQLite peer lifetime."""
import errno
import fcntl
import json
import os
import subprocess
import sys

node, actor, db, case = sys.argv[1:]
p = subprocess.Popen([node, actor, db, case], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
held = []
try:
    for stage in ('before', 'during', 'after', 'closed'):
        line = p.stdout.readline().strip()
        if line != stage:
            raise RuntimeError((stage, line))
        if not held:
            try:
                with open('/proc/locks') as locks:
                    records = [row.split() for row in locks]
            except OSError as exc:
                raise RuntimeError(f'A-L1 {case}: cannot read /proc/locks; check procfs access') from exc
            for filename, low, high in [(db, 0x40000002, 0x400001ff), (db+'-shm', 123, 127)]:
                fd = os.open(filename, os.O_RDWR)
                st = os.fstat(fd)
                key = (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
                matches = []
                for row in records:
                    if row[1:5] != ['POSIX', 'ADVISORY', 'READ', str(p.pid)]:
                        continue
                    a, b, ino = row[5].split(':')
                    if (int(a, 16), int(b, 16), int(ino)) == key and int(row[6]) <= high and int(row[7]) >= low:
                        matches.append(max(low, int(row[6])))
                if not matches:
                    raise RuntimeError(
                        f'A-L1 {case}: no peer lock in /proc/locks for {key} at {low}..{high}; '
                        'check PID namespace and overlayfs device mapping, then verify SQLite locking'
                    )
                held.append((fd, filename, st, matches[0]))
                print(json.dumps([p.pid, key, matches[0]]))
        acquired = []
        for fd, filename, st, offset in held:
            if stage != 'closed' and not os.path.samestat(st, os.stat(filename)):
                raise RuntimeError('identity changed')
            try:
                fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, offset)
            except OSError as e:
                if e.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
                acquired.append(False)
            else:
                fcntl.lockf(fd, fcntl.LOCK_UN, 1, offset)
                acquired.append(True)
        print(json.dumps([stage, *acquired]))
        p.stdin.write('x')
        p.stdin.flush()
    if p.wait(timeout=2):
        raise RuntimeError('actor failed')
finally:
    if p.poll() is None:
        p.kill()
        p.wait()
