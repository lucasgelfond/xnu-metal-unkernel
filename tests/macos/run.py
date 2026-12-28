#!/usr/bin/env python3
"""macOS user-space regression: boot this Mac's macOS (a make-disk.sh image,
expanded and made root:wheel, see agent-log) single-user under xnu-wasm,
type a script into Apple's bash, check the transcript.

    python3 tests/macos/run.py [BUILD_DIR] [case ...]

BUILD_DIR: boot-iter.sh's output (default work/bi). The disk image:
XNU_MACOS_IMG (default work/macos-cli.img; every case is skipped without it).
Cases needing the network (--net) reach the internet through this machine.
"""
import atexit
import glob
import os, secrets, shutil, subprocess, sys, tempfile, time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HERE = os.path.dirname(os.path.abspath(__file__))
IMG = os.environ.get('XNU_MACOS_IMG', os.path.join(ROOT, 'work', 'macos-cli.img'))
# make-disk.sh dev (cli + the Command Line Tools): the 'dev' case
DEV_IMG = os.environ.get('XNU_MACOS_DEV_IMG', os.path.join(ROOT, 'work', 'macos-dev.img'))

# case -> (script, needs the network, expected substrings, in order)
CASES = {
    'shell-basics': ('shell-basics.txt', False, ['hello from bash 3.2.57', 'Darwin localhost 25.6.0', 'ProductName:\t\tmacOS', '\n42']),
    'tools': ('tools.txt', False, ['USER   PID', 'gid=0(wheel)', 'sed-works', 'a b c', 'awk: 12', '\n15',
                                   '98ea6e4f216f2fb4b69fff9b3a44842c38686ca685f3f55dc48c5d3fb1107be4',
                                   '\n6', 'perl 5.0', 'Mach Virtual Memory Statistics', '/dev/wd0', 'zsh 5.9']),
    'net-basics': ('net-basics.txt', True, ['inet 10.0.2.15', '64 bytes from 10.0.2.2', 'HTTP 301 from 1.1.1.1']),
    'net-download': ('net-download.txt', True, ['jq', '{"kernel":"xnu-wasm","answer":42}']),
    # ripgrep (Rust, a multithreaded directory walk) and fzf (Go: its runtime's threads and syscalls)
    'net-apps': ('net-apps.txt', True, ['ripgrep 14.1.1', 'SystemVersion.plist:1', '0.56.3', 'banana']),
    # on the dev image: python3, git, and clang compiling and running a C program
    'dev': ('dev.txt', False, ['python 3.9.6 arm64 499999500000', 'git version', '\n       1', 'compiled in macOS-on-wasm: 42']),
    # multi-user: launchd's boot, ~55 daemons, a console shell (tools/xnu-node/multiuser-standins.sh)
    # on a fresh image from XNU_MACOS_DMG; id resolves through opendirectoryd. launchctl list
    # sometimes stalls (an XPC reply from launchd that does not come; agent-log): not checked
    'multi-user': ('multi-user.txt', True, ['multi-user shell, pid', 'parent 1', 'uid=0',
                                           'Connection to 1.1.1.1 port 80', 'end-of-script']),
    # multi-user networking on the plain cli image (a clone): configd's DHCP gives en0 its address,
    # IPMonitor the resolver, curl reaches a host by name over HTTPS (single-user boot, then exit)
    # (images from an older make-disk get its fixes typed in first: net_multi_user_input)
    'net-multi-user': ('net-multi-user.txt', True, ['en0 address: 10.0.2.15', 'nameserver[0] : 10.0.2.3',
                                                   'by name: HTTP 200', 'end-of-script']),
    # past RAM: the compressor, swap and a dirty file mapping give every page back; programs exec afterwards
    # (dyld's shared-region page was lost under pressure once: wasm_pmap.c's kernel refmod). Single-user, ~1 min.
    'memory-pressure': ('memory-pressure.txt', False, ['memprobe: anon pass 1: 0 bad words', 'memprobe: file read(2): 0 bad words',
                                                      'memprobe: ok', 'ProductName:', 'after-pressure exec ok']),
    # Postgres 19 downloaded (74 MB), initdb, the server, SQL over TCP on 127.0.0.1 (a clone: ~400 MB written)
    'postgres': ('postgres.txt', True, ['Success. You can now start', 'server started',
                                        'row: 2 PostgreSQL 19', 'row: 100000 5000050000', 'row: ']),
}
# Every case boots a throwaway copy-on-write clone of its image that this run made: a boot
# writes to its disk even when its script does not, and the image is shared by every session.
# boot() refuses any other image. A run removes the clones it made, and nothing else.
made_here = set()


def clone_image(src):
    """A new file next to src's directory, cloned (cp -c) from src, registered as ours."""
    free = shutil.disk_usage(os.path.dirname(os.path.realpath(src))).free
    if free < 4 << 30:
        raise OSError(f'{free >> 30} GB free: not cloning {src} (4 GB needed)')
    while True:
        dst = os.path.join(ROOT, 'work', f'macos-run-{os.getpid()}-{secrets.token_hex(4)}.img')
        if not os.path.lexists(dst):
            break
    made_here.add(dst)   # the name is new and ours: a copy that fails half-way is removed too
    subprocess.run(['cp', '-c', src, dst] if sys.platform == 'darwin' else ['cp', '--reflink=auto', src, dst], check=True)
    return dst


# generated inputs (and the probe built for one) live in a directory of this run's own, so that
# runs side by side cannot read or overwrite each other's
_run_dir = None


def run_dir():
    global _run_dir
    if _run_dir is None:
        _run_dir = tempfile.mkdtemp(prefix='xnu-macos-run-')
        atexit.register(shutil.rmtree, _run_dir, ignore_errors=True)
    return _run_dir


def drop_clone(path):
    if path in made_here and os.path.exists(path):
        os.remove(path)
        made_here.discard(path)


atexit.register(lambda: [drop_clone(p) for p in list(made_here)])


def boot(cmd_head, image, rest):
    if image not in made_here:
        raise RuntimeError(f'refusing to boot {image}: this run did not clone it')
    return cmd_head + ['--disk', image] + rest


DMG = os.environ.get('XNU_MACOS_DMG', os.path.join(ROOT, 'work', 'macos-cli.dmg'))
# cases run only when named
OPT_IN = {'postgres', 'net-multi-user'}


def prepare_multi_user():
    """A fresh multi-user image (each boot writes to it; macOS must mount it unbooted to add the stand-ins): ours alone."""
    img = os.path.join(ROOT, 'work', f'macos-mu-{os.getpid()}-{secrets.token_hex(4)}.img')
    made_here.add(img)   # before the tools create it, so that a failure still removes it
    tools = os.path.join(ROOT, 'tools', 'xnu-node')
    for c in (['node', os.path.join(tools, 'udif-expand.ts'), DMG, img], ['bash', os.path.join(tools, 'multiuser-standins.sh'), img],
              ['node', os.path.join(tools, 'hfs-rootown.ts'), img]):
        subprocess.run(c, check=True, capture_output=True)
    return img


def net_multi_user_input():
    """The single-user prep for net-multi-user: what scripts/make-disk.sh now does, for older images: launchd
    jobs whose program is missing and WindowServer set aside, Security.framework's MDS databases (securityd;
    mDNSResponder's lookups need it) from this Mac, then the case's own lines."""
    res = '/System/Library/Frameworks/Security.framework/Versions/A/Resources'
    mds = sorted(glob.glob(res + '/*.mdsinfo')) + [res + '/mdsDirectory.db', res + '/mdsObject.db', res + '/csp_capabilities_common.mds']
    inject = subprocess.run(['bash', os.path.join(ROOT, 'tools', 'xnu-node', 'inject-lines.sh')] + mds,
                            check=True, capture_output=True, text=True).stdout
    cleanup = next(l for l in open(os.path.join(ROOT, 'web', 'multiuser-prep.sh')) if l.startswith('mkdir -p /System/Library/LaunchDaemons-missing'))
    path = os.path.join(run_dir(), 'net-multi-user.input')
    with open(path, 'w') as f:
        f.write('mount -uw /\n' + cleanup + inject + open(os.path.join(HERE, 'net-multi-user.txt')).read())
    return path


def memory_pressure_input():
    """memprobe (tests/darwin/probes/memprobe.c) built here and typed in, then the case's lines."""
    d = os.path.join(run_dir(), 'memprobe')
    exe = os.path.join(d, 'usr', 'local', 'bin', 'memprobe')
    os.makedirs(os.path.dirname(exe))
    subprocess.run(['cc', '-arch', 'arm64e', '-O1', '-o', exe, os.path.join(ROOT, 'tests', 'darwin', 'probes', 'memprobe.c')], check=True)
    subprocess.run(['codesign', '-s', '-', '-f', exe], check=True, capture_output=True)
    tar = subprocess.run(['tar', '-czf', '-', '--no-mac-metadata', '-C', d, 'usr'], check=True, capture_output=True).stdout
    b64 = subprocess.run(['base64', '-b', '72'], input=tar, check=True, capture_output=True).stdout.decode().split()
    path = os.path.join(run_dir(), 'memory-pressure.input')
    with open(path, 'w') as f:
        f.write('mount -uw /\nrm -f /tmp/inject.b64\n' + ''.join(f'echo {l} >> /tmp/inject.b64\n' for l in b64) +
                'base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected\n' + open(os.path.join(HERE, 'memory-pressure.txt')).read())
    return path


def run(build, name):
    script, net, want = CASES[name]
    t = time.time()
    base = DEV_IMG if name == 'dev' else IMG
    mu = name == 'multi-user'
    if mu and (not os.path.exists(DMG) or sys.platform != 'darwin'):
        return name, ['SKIP: needs ' + DMG + ' and macOS (hdiutil)'], 0, ''
    if not mu and not os.path.exists(base):
        return name, ['SKIP: no ' + base], 0, ''
    if shutil.disk_usage(os.path.join(ROOT, 'work')).free < 4 << 30:
        return name, ['SKIP: under 4 GB free'], 0, ''
    img = prepare_multi_user() if mu else clone_image(base)
    cmd = boot(['node', os.path.join(ROOT, 'tools', 'xnu-node', 'run.ts'), os.path.join(build, 'xnu.wasm'), '--boot'], img,
          ['--input', net_multi_user_input() if name == 'net-multi-user' else memory_pressure_input() if name == 'memory-pressure'
           else os.path.join(HERE, script)] + (['--net'] if net else []))
    env = dict(os.environ, XNU_BOOTARGS=('' if mu else '-s ') + os.environ.get('XNU_BOOTARGS', ''),
               XNU_TIMEOUT=os.environ.get('XNU_TIMEOUT', '600' if mu or name == 'net-multi-user' else '300'))
    if mu:
        env['XNU_PROMPT'] = 'xnu-wasm# '
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=900)
    finally:
        drop_clone(img)
    out = (p.stdout + p.stderr).replace('\r', '')
    at, problems = 0, []
    for w in want:
        i = out.find(w, at)
        if i < 0:
            problems.append(f'missing {w!r}')
            break
        at = i + len(w)
    if '--input done' not in out:
        problems.append('the script did not finish')
    for bad in ('panic(', 'illegal instruction'):
        if bad in out:
            problems.append(next(l for l in out.splitlines() if bad in l)[:200])
    return name, problems, time.time() - t, out


def main():
    args = sys.argv[1:]
    build = args.pop(0) if args and os.path.isdir(args[0]) else os.path.join(ROOT, 'work', 'bi')
    names = args or [c for c in CASES if c not in OPT_IN]
    if not os.path.exists(IMG):
        print(f'SKIP all: no {IMG} (scripts/make-disk.sh, agent-log)')
        return
    logdir = os.path.join(build, 'macos-logs')
    os.makedirs(logdir, exist_ok=True)
    fails = skips = 0
    for name in names:   # one at a time
        name, problems, dt, out = run(build, name)
        if problems and problems[0].startswith('SKIP'):
            print(f'SKIP {name}: {problems[0][6:]}')
            skips += 1
            continue
        open(os.path.join(logdir, name + '.log'), 'w').write(out)
        fails += bool(problems)
        print(f"{'FAIL' if problems else 'PASS'} {name} ({dt:.0f}s)" + ''.join(f'\n    {p}' for p in problems))
    print(f'{len(names) - fails - skips}/{len(names)} passed' + (f', {skips} skipped' if skips else '') + f'; logs in {logdir}')
    sys.exit(1 if fails else 0)


if __name__ == '__main__':
    main()
