const assert = require('assert/strict');
function verify(a, packet, local, reply) {
  const shown = [],
    errors = [];
  for (const id of reply.ids) {
    const r = local.rows.find((row) => row.id === id);
    if (!r || !packet.rows.some((e) => e[0] === id && e[3] === r.code)) {
      errors.push(id);
      continue;
    }
    const d = a.index.fileAt(a.file(r.file));
    if (!d) {
      errors.push(id);
      continue;
    }
    const lines = d.text.split('\n'),
      snip = lines.slice(r.line - 1, r.end).join('\n');
    const clean = (text) =>
      text
        .replace(/\\\s*\n/g, ' ')
        .replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    assert(clean(snip).includes(clean(r.code)), [id, snip, r.code].join(' '));
    for (const pp of r.pp) assert(clean(lines.slice(pp.line - 1, pp.end).join('\n')).includes(clean(pp.code)));
    shown.push(r);
  }
  return { shown, errors };
}
module.exports = { verify };
