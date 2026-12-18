/**
 * Normalize a folder name the user is still typing: lowercase, whitespace →
 * dashes, strip non-[a-z0-9_-], collapse repeated dashes, cap at 64 chars.
 *
 * Unlike {@link slugifyFolderName} it keeps leading/trailing `-` and `_`: a
 * separator typed at the end is the start of the next word ("jev-" on the way
 * to "jev-mod"), so trimming it per keystroke makes separators untypeable.
 * Finish with `slugifyFolderName` once the edit is done.
 */
export function normalizeFolderNameInput(input: string): string {
  return input
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/-+/g, '-')
    .slice(0, 64);
}

/**
 * Normalize an arbitrary string into a filesystem-safe folder slug.
 *
 * Rules: {@link normalizeFolderNameInput} (on the whitespace-trimmed input),
 * then strip leading/trailing `-` and `_`. Order matters: the edge trim
 * happens AFTER the length cap so a mid-segment cut never leaves a trailing
 * dash.
 *
 * Used identically on the client (modal preview/normalization) and the
 * server (`POST /tanks` route) so what the user sees is what gets stored.
 */
export function slugifyFolderName(input: string): string {
  return normalizeFolderNameInput(input.trim()).replace(/^[-_]+|[-_]+$/g, '');
}
