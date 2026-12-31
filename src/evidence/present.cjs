const group = require('./cards.cjs');
const { role } = require('./focus.cjs');
// Use spare slots to keep the most relevant three locations individually clickable.
function present(verified) {
  const sets = group(verified);
  while (sets.length < 3) {
    const k = sets.findLastIndex((rows) => rows.length > 1);
    if (k < 0) break;
    const rows = sets[k];
    sets.splice(k, 1, rows.slice(0, -1), rows.slice(-1));
  }
  return sets.map((rows) => {
    const r = rows[0],
      end = rows.at(-1).end;
    const types = [...new Set(rows.map(role))];
    return {
      ...r,
      end,
      code: rows.map((x) => x.code).join('\n'),
      role: types.slice(0, 2).join(' · '),
      ids: rows.map((x) => x.id)
    };
  });
}
module.exports = present;
