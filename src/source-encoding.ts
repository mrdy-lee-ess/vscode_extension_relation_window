import { encodingExists, getDecoder } from 'iconv-lite';

// The editor, disk reader and cache must agree on UTF-16 offsets. Never parse a prefix.
export const maxSourceChars = 8_000_000;
export const maxSourceBytes = 3 * maxSourceChars + 3; // UTF-8 plus optional BOM
// Large device headers can hold the syntax tree, symbols and directive tables
// at once. Budget for transient allocations before parsing or rehydration.
export function largeSourceReservation(chars: number) {
  return chars > 2_000_000 ? chars * 128 : 0;
}
export function checkSourceSize(chars: number, bytes = 0) {
  if (chars > maxSourceChars || bytes > maxSourceBytes)
    throw new Error(`File exceeds the ${maxSourceChars.toLocaleString('en-US')} character analysis limit`);
}

export function sourceDecoder(bytes: Uint8Array, encoding = 'utf8') {
  const label = encoding === 'utf8bom' ? 'utf8' : encoding;
  const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 'utf-8'
    : bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le'
    : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : undefined;
  // VS Code omits the encoding marker from TextDocument.getText() and its offsets.
  return getDecoder(bom ?? (encodingExists(label) ? label : 'utf8'));
}
