/**
 * Byte sequences sent to the PTY for accessory-bar keys. These are written
 * verbatim via window.server.terminal.sendInput — no synthetic DOM events.
 */
export const KEY_BYTES = {
  enter: '\r',
  esc: '\x1b',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  ctrlC: '\x03',
  ctrlD: '\x04',
} as const;

export type AccessoryKey = keyof typeof KEY_BYTES;

/**
 * Map a single printable character to its Ctrl-<char> control byte.
 * ASCII control codes 0x00–0x1f correspond to chars 0x40 ('@') – 0x5f ('_'),
 * so the control byte is (uppercased code − 64). Characters outside that
 * range have no control representation and are returned unchanged.
 */
export function ctrlByte(char: string): string {
  if (char.length !== 1) return char;
  const code = char.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) {
    return String.fromCharCode(code - 64);
  }
  return char;
}
