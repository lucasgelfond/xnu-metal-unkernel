// Make an HFS+ disk image's files root:wheel (host/hfs-rootown.ts), in place.
//   node tools/xnu-node/hfs-rootown.ts IMAGE      (GPT images: the first HFS+ partition)
//   ... IMAGE --from UID:GID   convert those owners (files added after a first run)
import fs from 'node:fs';
import { hfsVolume } from '../../host/kernel.ts';
import { hfsRootOwn } from '../../host/hfs-rootown.ts';
const file = process.argv[2];
const fd = fs.openSync(file, 'r+');
const raw = {
  size: fs.fstatSync(fd).size, ro: false,
  read: (u8, pos) => fs.readSync(fd, u8, 0, u8.length, pos),
  write: (u8, pos) => fs.writeSync(fd, u8, 0, u8.length, pos),
};
const fi = process.argv.indexOf('--from');
const from = fi > 0 ? (([u, g]) => ({ uid: Number(u), gid: Number(g ?? u) }))(process.argv[fi + 1].split(':')) : null;
const r = hfsRootOwn(hfsVolume(raw, file, (s) => process.stdout.write(s)), null, from);
console.log(`${file}: ${r.records} catalog records, files of uid ${r.uid}/gid ${r.gid} -> root:wheel (${r.changed} owners changed)${r.owners ? `, ${r.owners} owners from the image's list` : ''}`);
