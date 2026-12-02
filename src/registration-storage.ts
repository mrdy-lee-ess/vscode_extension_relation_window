import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { FileAnalysis } from './model';

const fields = ['registrationPrograms', 'registrationInitializers', 'statementConditions'] as const;
type Field = typeof fields[number];

export function packRegistrations(file: FileAnalysis): FileAnalysis {
  if ((!file.registrationPrograms && !file.registrationInitializers) || file.packedRegistrations || !fields.some(field => file[field]?.length)) return file;
  const packed: NonNullable<FileAnalysis['packedRegistrations']> = { programCount: file.registrationPrograms?.length ?? 0 };
  const result = { ...file, packedRegistrations: packed };
  for (const field of fields) {
    if (!file[field]?.length) continue;
    // Copy the compressed slice; zlib's last output slab can exceed a small file's entire IR.
    packed[field] = Buffer.from(deflateRawSync(serialize(file[field]), { level: 1 }));
    delete result[field];
  }
  return result;
}

export function registrationField<K extends Field>(file: FileAnalysis, field: K): FileAnalysis[K] {
  const bytes = file.packedRegistrations?.[field];
  return bytes ? deserialize(inflateRawSync(bytes)) : file[field];
}

export function unpackRegistrations(file: FileAnalysis): FileAnalysis {
  if (!file.packedRegistrations) return file;
  const { packedRegistrations, ...unpacked } = file;
  for (const field of fields) if (packedRegistrations[field]) Object.assign(unpacked, { [field]: registrationField(file, field) });
  return unpacked;
}
