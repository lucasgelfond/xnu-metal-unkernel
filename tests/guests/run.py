#!/usr/bin/env python3
"""Boot regression: run each test guest as init under xnu-wasm and check it.

    python3 tests/guests/run.py [BUILD_DIR] [guest ...]

BUILD_DIR holds xnu.wasm and kwemu.wasm (tools/xnu-node/boot-iter.sh output,
default /tmp/bi). Each guest is a static arm64e Mach-O from
tests/darwin/mac-built, booted from the RAM disk as /sbin/launchd. A guest
passes when every line of its expected transcript appears, in order, in the
console output and init exits with status 0 ("initproc failed to start ...
exit status 0" is the kernel's reaction to init exiting, which is expected).

Expected transcripts are the dynamic twins' output on the real Mac
(*_dyn.out); numbers are normalized (0x... and decimal port names differ
between machines: compare the format, not the values).
"""
import concurrent.futures as cf, json, os, re, shutil, subprocess, sys, time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
MB = os.path.join(ROOT, 'tests', 'darwin', 'mac-built')
RUN = os.path.join(ROOT, 'tools', 'xnu-node', 'run.ts')

CASES = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'cases.json')))
# guest -> expected transcript (list of lines) or file name in MB
GUESTS = {g: c.get('want') or c['wantFile'] for g, c in CASES['ramdisk'].items()}
EXIT_OK = re.compile(CASES['exitOk'])

# Boots from a host disk (port/bsd-wasm/wasm_disk.c, rd=wd0): name -> (make the
# image, expected lines, regex for a good end). An empty HFS+ volume proves the
# disk driver and the HFS kext mount the root; init is missing, so exec fails.
def empty_hfs(path):
    if sys.platform == 'darwin':  # newfs_hfs on macOS formats devices only; hdiutil makes a flat UDRW image
        if os.path.exists(path):
            os.remove(path)
        subprocess.run(['hdiutil', 'create', '-quiet', '-size', '64m', '-fs', 'HFS+', '-volname', 'testroot',
                        '-layout', 'NONE', '-type', 'UDIF', path + '.dmg'], check=True)
        os.rename(path + '.dmg', path)
        return True
    open(path, 'wb').truncate(64 << 20)
    for tool in (['mkfs.hfsplus', '-s', '-v', 'testroot'], ['newfs_hfs', '-s', '-v', 'testroot']):
        if shutil.which(tool[0]):
            subprocess.run(tool + [path], check=True, capture_output=True)
            return True
    return False
def file_root(path):
    """file_static as init, reading /test/hello.c from HFS+ (macOS: hdiutil -srcfolder)."""
    if sys.platform != 'darwin':
        return False
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        for sub in ('sbin', 'test', 'dev'):
            os.makedirs(os.path.join(d, sub))
        shutil.copy(os.path.join(MB, 'file_static'), os.path.join(d, 'sbin', 'launchd'))
        shutil.copy(os.path.join(MB, 'hello.c'), os.path.join(d, 'test', 'hello.c'))
        if os.path.exists(path):
            os.remove(path)
        subprocess.run(['hdiutil', 'create', '-quiet', '-size', '32m', '-fs', 'Case-sensitive HFS+', '-volname', 'xnuroot',
                        '-srcfolder', d, '-format', 'UDRW', path + '.dmg'], check=True)
        os.rename(path + '.dmg', path)
    return True
MAKERS = {'empty_hfs': empty_hfs, 'file_root': file_root}
DISKS = {n: (MAKERS[c['image']], c['want'], re.compile(c['end'])) for n, c in CASES['disk'].items()}


def norm(line):
    return re.sub(r'0x[0-9a-fA-F]+', '0xN', line).rstrip()


def expected(guest):
    e = GUESTS[guest]
    if isinstance(e, str):
        e = open(os.path.join(MB, e)).read().splitlines()
    return [norm(l) for l in e if l.strip()]


def run(build, guest, timeout):
    env = dict(os.environ, XNU_TIMEOUT=str(timeout))
    t = time.time()
    if guest in DISKS:
        make, want, end = DISKS[guest]
        img = os.path.join(build, guest + '.img')
        if not make(img):
            return guest, ['SKIP: cannot make the image here'], 0, ''
        t = time.time()  # the guest's time, not the image's (hdiutil takes 1 to 12 s)
        boot = ['--disk', img]
        want = [norm(l) for l in want]
    else:
        boot = ['--ramdisk', os.path.join(MB, guest)]
        want, end = expected(guest), EXIT_OK
    p = subprocess.run(['node', RUN,
                        os.path.join(build, 'xnu.wasm'), '--boot'] + boot,
                       stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=timeout + 120)
    out = p.stdout + p.stderr
    got = [norm(l) for l in out.splitlines()]
    i = 0
    for l in got:
        if i < len(want) and l == want[i]:
            i += 1
    problems = []
    if i < len(want):
        problems.append(f'missing expected line {i + 1}: {want[i]!r}')
    if not end.search(out):
        m = re.search(r'panic\(.*', out)
        problems.append('wrong ending' + (f': {m.group(0)[:200]}' if m else ''))
    return guest, problems, time.time() - t, out


def main():
    args = sys.argv[1:]
    build = args.pop(0) if args and os.path.isdir(args[0]) else '/tmp/bi'
    guests = args or list(GUESTS) + list(DISKS)
    timeout = int(os.environ.get('XNU_TIMEOUT', '90'))
    jobs = int(os.environ.get('JOBS', '2'))
    logdir = os.path.join(build, 'guest-logs')
    os.makedirs(logdir, exist_ok=True)
    fails = 0
    with cf.ThreadPoolExecutor(jobs) as pool:
        for guest, problems, dt, out in pool.map(lambda g: run(build, g, timeout), guests):
            open(os.path.join(logdir, guest + '.log'), 'w').write(out)
            if problems and problems[0].startswith('SKIP'):
                print(f'SKIP {guest}: {problems[0][6:]}')
                continue
            status = 'PASS' if not problems else 'FAIL'
            fails += bool(problems)
            print(f'{status} {guest} ({dt:.0f}s)' + ''.join(f'\n    {p}' for p in problems))
    print(f'{len(guests) - fails}/{len(guests)} passed; logs in {logdir}')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
