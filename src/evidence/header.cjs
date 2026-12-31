// Keep literal relative header names. Never send local absolute paths.
function spelling(name) {
  if (/^(?:[A-Za-z0-9_+-][A-Za-z0-9_.+-]*\/)*[A-Za-z0-9_+-][A-Za-z0-9_.+-]*$/.test(name)) return name;
  return '…/' + name.split(/[\\/]/).at(-1);
}
module.exports = spelling;
