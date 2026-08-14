// Local safelist/blocklist for senders that must never be touched.
const fs = require('fs');
const path = require('path');

const SAFELIST_FILE = path.join(__dirname, '..', '..', 'safelist.json');

const DEFAULT = {
  neverUnsubscribe: [],
  neverDelete: [],
  blocklist: [],
};

function load() {
  if (!fs.existsSync(SAFELIST_FILE)) return { ...DEFAULT, neverUnsubscribe: [], neverDelete: [], blocklist: [] };
  try {
    return { ...DEFAULT, ...JSON.parse(fs.readFileSync(SAFELIST_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT };
  }
}

function save(data) {
  fs.writeFileSync(SAFELIST_FILE, JSON.stringify(data, null, 2));
}

function addToList(listName, key) {
  const data = load();
  if (!data[listName].includes(key)) data[listName].push(key);
  save(data);
  return data;
}

function removeFromList(listName, key) {
  const data = load();
  data[listName] = data[listName].filter((k) => k !== key);
  save(data);
  return data;
}

function isBlocked(key, action) {
  const data = load();
  if (action === 'unsubscribe' && data.neverUnsubscribe.includes(key)) return true;
  if (action === 'delete' && data.neverDelete.includes(key)) return true;
  if (action === 'blocklist' && data.blocklist.includes(key)) return true;
  return false;
}

function getSafelist() {
  return load();
}

module.exports = {
  load,
  save,
  addToList,
  removeFromList,
  isBlocked,
  getSafelist,
  SAFELIST_FILE,
};
