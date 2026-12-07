import { encodingExists, getDecoder } from 'iconv-lite';

export function sourceDecoder(bytes: Uint8Array, encoding = 'utf8') {
  const label = encoding === 'utf8bom' ? 'utf8' : encoding;
  const bom = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 'utf-8'
    : bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le'
    : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : undefined;
  // Keep the BOM in the indexed source so offsets still match the original file.
  return getDecoder(bom ?? (encodingExists(label) ? label : 'utf8'), { stripBOM: false });
}
