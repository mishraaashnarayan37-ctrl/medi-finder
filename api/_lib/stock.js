// Matches a requested medicine against a pharmacy's uploaded stock list.
// Same rules as the prototype: every meaningful word of the medicine name and
// every number in name + strength must appear in one stock row.

const STOP = new Set(`tab tabs tablet tablets cap caps capsule capsules syp syr syrup inj injection injections susp suspension
drop drops oral sol solution cream gel oint ointment lotion powder sachet vial amp ampoule bottle pack strip strips
mg mcg ml gm gms kg iu ip bp usp nos pcs each and the with for`.split(/\s+/));

const isNum = (w) => /^\d+(\.\d+)?$/.test(w);
const normNum = (w) => String(parseFloat(w));

export function tokens(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/µ/g, 'mc')
    .replace(/([a-z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-z])/g, '$1 $2')
    .split(/[^a-z0-9.]+/)
    .map((w) => w.replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
}

export function indexStock(rows) {
  return rows.map((r) => {
    const t = tokens(r.name);
    return { qty: r.qty, words: new Set(t.filter((w) => !isNum(w))), nums: new Set(t.filter(isNum).map(normNum)) };
  });
}

/** @returns {{inStock: boolean} | null} null when the list can't answer */
export function matchStock(item, indexed) {
  const nameTokens = tokens(item.name);
  const words = nameTokens.filter((w) => !isNum(w) && w.length >= 3 && !STOP.has(w));
  const nums = [...nameTokens, ...tokens(item.strength)].filter(isNum).map(normNum);
  if (!words.length) return null;
  const hits = indexed.filter((r) => words.every((w) => r.words.has(w)) && nums.every((n) => r.nums.has(n)));
  return hits.length ? { inStock: hits.some((r) => r.qty > 0) } : null;
}
