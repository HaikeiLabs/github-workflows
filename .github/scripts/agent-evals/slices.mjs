// Splitting a profile's work into n slices.
import crypto from 'node:crypto';

// Contiguous slices of the units, in order, balanced by weight: slice i ends
// at the first unit whose running weight reaches i/n of the total. Never more
// slices than units, never an empty slice. Each slice is a list of
// {suite, ids}, one entry per suite.
export function partition(units, n) {
  const count = Math.max(0, Math.min(Math.floor(n), units.length));
  if (!count) return [];
  const total = units.reduce((s, u) => s + u.weight, 0);
  const slices = Array.from({ length: count }, () => []);
  let acc = 0;
  let i = 0;
  units.forEach((u, idx) => {
    const left = units.length - idx;
    // Leave at least one unit for every slice still to come.
    if (slices[i].length && (acc >= ((i + 1) * total) / count || left <= count - 1 - i)) i = Math.min(i + 1, count - 1);
    acc += u.weight;
    const groups = slices[i];
    const last = groups[groups.length - 1];
    if (last && last.suite === u.suite) last.ids.push(...u.ids);
    else groups.push({ suite: u.suite, ids: [...u.ids] });
  });
  return slices;
}

// A short, stable id of a partition: rotation history only counts slices of
// the same partition, so a new or changed suite starts a fresh round.
export const planKey = (slices) => crypto.createHash('sha256').update(JSON.stringify(slices)).digest('hex').slice(0, 8);

// Integer ids as the skills runner's --cases spec: consecutive ids as a range.
export function casesSpec(ids) {
  const parts = [];
  for (let i = 0; i < ids.length; i++) {
    let j = i;
    while (j + 1 < ids.length && ids[j + 1] === ids[j] + 1) j++;
    parts.push(j > i ? `${ids[i]}-${ids[j]}` : String(ids[i]));
    i = j;
  }
  return parts.join(',');
}
