// Unit tests of pix.ts on real pictures: node --test tests/desktop/pix.test.ts
// Uses docs/checkpoint-2026-11-30/*.png (992 x 745 screenshots of the desktop in Chrome); extra pictures
// (a directory of PNGs) through XNU_DESKTOP_PNGS are only decoded and run through the detectors for crashes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as P from './pix.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CK = path.join(HERE, '../../docs/checkpoint-2026-11-30');
const load = (f) => P.decodePng(fs.readFileSync(path.join(CK, f)));
const calc = load('chrome-calculator-42.png'), rest = load('chrome-restored-after-reboot.png');
const REF = JSON.parse(fs.readFileSync(path.join(HERE, 'ref/calc-42.json'), 'utf8'));
const blank = (w, h, c) => ({ w, h, d: Uint8Array.from({ length: w * h * 4 }, (_, i) => (i % 4 === 3 ? 255 : c)) });

test('png decoder: size and known pixels', () => {
  assert.equal(calc.w, 992); assert.equal(calc.h, 745);
  assert.deepEqual(P.px(calc, 685, 150), [230, 230, 230]);   // Finder window background behind the icon
  assert.deepEqual(P.px(calc, 500, 20), [45, 45, 50]);   // the desktop behind the menu bar
});

test('dock: seen in both desktops, not on a bare wallpaper', () => {
  assert.ok(P.dockVisible(calc)); assert.ok(P.dockVisible(rest));
  assert.ok(!P.dockVisible(blank(992, 745, 44)));
  // the same picture with the band painted over with the wallpaper colour
  const cut = { ...rest, d: Uint8Array.from(rest.d) };
  const [x, y, w, h] = P.dockBand(cut);
  for (let j = y; j < y + h + 4; j++) for (let i = 0; i < cut.w; i++) { const o = (j * cut.w + i) * 4; cut.d[o] = 44; cut.d[o + 1] = 44; cut.d[o + 2] = 49; }
  assert.ok(!P.dockVisible(cut));
});

test('diffFraction: identical 0, different regions > 0', () => {
  assert.equal(P.diffFraction(calc, calc, [0, 0, 992, 745]), 0);
  assert.ok(P.diffFraction(calc, rest, [0, 0, 992, 745]) > 0.2);
  assert.ok(P.diffFraction(calc, rest, [900, 0, 90, 30], 12) < 0.5);   // menu bar's right end is the clock text only
});

test('light window: the Finder window and the TextEdit window', () => {
  const f = P.findLightWindow(calc), t = P.findLightWindow(rest);
  assert.ok(Math.abs(f.x - 50) <= 3 && Math.abs(f.y - 88) <= 3 && Math.abs(f.w - 892) <= 6 && Math.abs(f.h - 422) <= 6, JSON.stringify(f));
  assert.ok(Math.abs(t.x - 77) <= 3 && Math.abs(t.y - 53) <= 3 && Math.abs(t.w - 584) <= 6, JSON.stringify(t));
  assert.equal(P.findLightWindow(blank(992, 745, 44)), null);
});

test('calculator: buttons of the active window are where the clicks went (7 x 6 on the checkpoint)', () => {
  const c = P.findCalculator(calc);
  assert.ok(c && c.discs >= 4);
  const near = ([x, y]: number[], [ex, ey]: number[]) => Math.hypot(x - ex, y - ey) < 8;
  assert.ok(near(c.buttons['7'], [93, 547]), c.buttons['7'] as any);
  assert.ok(near(c.buttons['*'], [250, 547]), c.buttons['*'] as any);
  assert.ok(near(c.buttons['6'], [198, 599]), c.buttons['6'] as any);
  assert.ok(near(c.buttons['AC'], [145, 495]), c.buttons['AC'] as any);
  assert.equal(P.findCalculator(rest), null);   // inactive window: grey operators, not found as active
  assert.equal(P.findCalculator(blank(992, 745, 44)), null);
});

test('calculator: found whether active or not', () => {
  assert.ok(P.findCalculatorAny(calc)); assert.ok(P.findCalculatorAny(rest));
  assert.equal(P.findCalculatorAny(blank(992, 745, 44)), null);
});

test('calculator read-out: 42 matches the reference in both pictures, a different place does not', () => {
  const c = P.findCalculator(calc);
  assert.ok(P.calcDisplayScore(calc, c, REF) > 0.95);
  const shifted = { ...c, display: [c.display[0], c.display[1] + 150, 0, 0] };   // over the buttons
  assert.ok(P.calcDisplayScore(calc, shifted, REF) < 0.5);
  // the inactive window's picture, anchored by hand (its operators are grey): the read-out has the same ink
  const ra = { display: [c.display[0] - 0, c.display[1] - 53, 0, 0] };   // that window sits one row (53 px) higher
  const sc = P.calcDisplayScore(rest, ra, REF);
  assert.ok(sc > 0.8, `inactive window's read-out ${sc}`);
});

test('finder icon: found in a Finder window of the Applications folder, null when it is not there', () => {
  const w = P.findLightWindow(calc);
  const i = P.findFinderIcon(calc, w);
  assert.ok(i && Math.abs(i.x - 715) < 4 && Math.abs(i.y - 183) < 4, JSON.stringify(i));
  assert.equal(P.findFinderIcon(rest, P.findLightWindow(rest)), null);   // TextEdit's page
});

test('every PNG we are pointed at runs through the detectors', { skip: !process.env.XNU_DESKTOP_PNGS }, () => {
  for (const f of fs.readdirSync(process.env.XNU_DESKTOP_PNGS).filter((x) => x.endsWith('.png'))) {
    const im = P.decodePng(fs.readFileSync(path.join(process.env.XNU_DESKTOP_PNGS, f)));
    P.dockStats(im); P.findLightWindow(im); P.findCalculator(im); P.findCalculatorAny(im);
  }
});
