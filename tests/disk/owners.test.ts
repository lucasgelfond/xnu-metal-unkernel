// host/hfs-rootown.ts on a small HFS+ volume, checked by macOS itself (owners on, fsck_hfs):
// everything root:wheel, then the owners of the image's own list (xnu-wasm-owners).
//   node tests/disk/owners.test.ts      (macOS; hdiutil, no root)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync as run } from 'node:child_process';
import { hfsVolume } from '../../host/kernel.ts';
import { hfsRootOwn } from '../../host/hfs-rootown.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owners-'));
const img = path.join(dir, 'v.img');
let mounted = null;
test.after(() => { if (mounted) try { run('hdiutil', ['detach', '-quiet', '-force', mounted]); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
const attach = (...o) => {
  const out = run('hdiutil', ['attach', '-imagekey', 'diskimage-class=CRawDiskImage', '-nobrowse', '-noverify', '-noautoopen', ...o, img], { encoding: 'utf8' });
  const l = out.trim().split('\n').find((x) => x.includes('/Volumes/'));
  mounted = l.split(/\s+/)[0];
  return { dev: l.split(/\s+/)[0], mnt: l.slice(l.indexOf('/Volumes/')).trim() };
};
const own = (p) => { const s = fs.lstatSync(p); return `${s.uid}:${s.gid} ${(s.mode & 0o7777).toString(8)}`; };
function rootOwn(from = null) {
  const fd = fs.openSync(img, 'r+');
  const raw = { size: fs.fstatSync(fd).size, ro: false, read: (u8, at) => fs.readSync(fd, u8, 0, u8.length, at), write: (u8, at) => fs.writeSync(fd, u8, 0, u8.length, at) };
  const r = hfsRootOwn(hfsVolume(raw, img, () => {}), null, from);
  fs.closeSync(fd);
  return r;
}

test('owners of the image\'s list survive, everything else is root:wheel', { skip: process.platform !== 'darwin' }, () => {
  run('hdiutil', ['create', '-quiet', '-size', '20m', '-fs', 'Case-sensitive Journaled HFS+', '-volname', 'owntest', '-layout', 'GPTSPUD', '-type', 'UDIF', path.join(dir, 'v.dmg')]);
  run('hdiutil', ['convert', '-quiet', path.join(dir, 'v.dmg'), '-format', 'UDTO', '-o', path.join(dir, 'v')]);
  fs.renameSync(path.join(dir, 'v.cdr'), img);
  let v = attach();
  const at = (...p) => path.join(v.mnt, ...p);
  for (const d of ['System/Library/xnu-wasm', 'private/var/db/analyticsd', 'private/var/db/other', 'Users/xnu/Library/Preferences', 'usr/bin', 'usr/lib']) fs.mkdirSync(at(d), { recursive: true });
  for (const f of ['Users/xnu/Library/Preferences/a.plist', 'private/var/db/analyticsd/inside', 'private/var/db/other/f']) fs.writeFileSync(at(f), 'x');
  for (const f of ['usr/bin/login', 'usr/bin/write', 'usr/bin/cat', 'usr/lib/login']) fs.writeFileSync(at(f), 'x', { mode: 0o555 });
  for (let i = 0; i < 300; i++) fs.writeFileSync(at('Users/xnu', `f${i}`), '');   // several catalog nodes
  fs.symlinkSync('Library', at('Users/xnu/link'));
  fs.writeFileSync(at('System/Library/xnu-wasm/xnu-wasm-owners'),
    '# comment\n263 263 0750 - /private/var/db/analyticsd\n24 26 0755 - /private/var/db/other\n501 20 - R /Users/xnu\n24 24 0755 - /private/var/networkd\n' +
    '0 0 4555 - /usr/bin/login\n0 4 2555 - /usr/bin/write\n0 0 4555 - /usr/bin/absent\n0 0 4555 - /usr/absent/login\n');
  run('hdiutil', ['detach', '-quiet', v.dev]); mounted = null;

  const check = () => {
    const raw = run('hdiutil', ['attach', '-imagekey', 'diskimage-class=CRawDiskImage', '-nomount', img], { encoding: 'utf8' });
    const part = raw.split('\n').find((x) => x.includes('Apple_HFS')).split(/\s+/)[0];
    try { run('/sbin/fsck_hfs', ['-n', '-f', part.replace('/dev/', '/dev/r')], { encoding: 'utf8' }); } finally { run('hdiutil', ['detach', '-quiet', part]); }
    v = attach('-owners', 'on');
    assert.equal(own(at('private/var/db/analyticsd')), '263:263 750');
    assert.equal(own(at('private/var/db/other')), '24:26 755');
    assert.equal(own(at('private/var/db/other/f')).split(' ')[0], '0:0');   // not R
    assert.throws(() => fs.readdirSync(at('private/var/db/analyticsd')), /EACCES/);   // macOS enforces it
    assert.equal(own(at('System/Library/xnu-wasm/xnu-wasm-owners')).split(' ')[0], '0:0');
    for (const p of ['Users/xnu', 'Users/xnu/Library', 'Users/xnu/Library/Preferences', 'Users/xnu/Library/Preferences/a.plist', 'Users/xnu/f0', 'Users/xnu/f299', 'Users/xnu/link'])
      assert.equal(own(at(p)).split(' ')[0], '501:20', p);
    assert.equal(own(at('Users')).split(' ')[0], '0:0');
    assert.equal(own(at('usr/bin/login')), '0:0 4555');   // set-id files, by path
    assert.equal(own(at('usr/bin/write')), '0:4 2555');
    for (const f of ['usr/bin/cat', 'usr/lib/login']) assert.equal(own(at(f)), '0:0 555');
    run('hdiutil', ['detach', '-quiet', v.dev]); mounted = null;
  };
  const r = rootOwn();
  assert.equal(r.uid, process.getuid());
  assert.ok(r.owners >= 306, `owners ${r.owners}`);
  check();
  assert.equal(rootOwn().changed, 0);              // again: nothing left to convert
  check();
  rootOwn({ uid: 501, gid: 20 });                  // files added later: the list wins over --from
  check();
});
