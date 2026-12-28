// KeyboardEvent.code (the physical key, layout-independent) -> USB HID usage on
// the Keyboard/Keypad page (0x07), what the guest's HID keyboard reports
// (port/hid-wasm/XNUWasmHIDDevice.cpp). The UI Events code values are named
// after these usages, so the map is 1:1; the guest's keyboard layout decides
// the characters, as on a real Mac.
const letters = Object.fromEntries([...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((c, i) => [`Key${c}`, 0x04 + i]));
const digits = Object.fromEntries([...'1234567890'].map((c, i) => [`Digit${c}`, 0x1e + i]));
const fkeys = Object.fromEntries([...Array(12)].map((_, i) => [`F${i + 1}`, 0x3a + i]).concat([...Array(12)].map((_, i) => [`F${i + 13}`, 0x68 + i])));
const numpad = Object.fromEntries([...'123456789'].map((c, i) => [`Numpad${c}`, 0x59 + i]));
export const HID = {
  ...letters, ...digits, ...fkeys, ...numpad,
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e,
  BracketLeft: 0x2f, BracketRight: 0x30, Backslash: 0x31, IntlHash: 0x32, Semicolon: 0x33, Quote: 0x34,
  Backquote: 0x35, Comma: 0x36, Period: 0x37, Slash: 0x38, CapsLock: 0x39,
  PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a, PageUp: 0x4b, Delete: 0x4c,
  End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51, ArrowUp: 0x52,
  NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57,
  NumpadEnter: 0x58, Numpad0: 0x62, NumpadDecimal: 0x63, IntlBackslash: 0x64, ContextMenu: 0x65,
  Power: 0x66, NumpadEqual: 0x67, Help: 0x75, NumpadComma: 0x85, IntlRo: 0x87, KanaMode: 0x88,
  IntlYen: 0x89, Lang1: 0x90, Lang2: 0x91,
  ControlLeft: 0xe0, ShiftLeft: 0xe1, AltLeft: 0xe2, MetaLeft: 0xe3,
  ControlRight: 0xe4, ShiftRight: 0xe5, AltRight: 0xe6, MetaRight: 0xe7,
};

// modifier bits of a record (unused by the HID device: modifier keys are keys)
export const modifiers = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0) |
  (e.getModifierState?.('CapsLock') ? 16 : 0);
