// Clockify-like typing: "9", "930" or "9:30" are times; "45" is minutes and "130" or "1:30" an hour and a half.
const pad = (n) => String(n).padStart(2, '0');

export const parseTime = (text) => {
  const m = /^\s*(\d{1,2})(?:[:.h]?(\d{2}))?\s*$/.exec(String(text));
  if (!m || Number(m[1]) > 23 || Number(m[2] || 0) > 59) return null;
  return { h: Number(m[1]), m: Number(m[2] || 0) };
};

export const parseDuration = (text) => {
  const t = String(text).trim();
  const m = /^(\d{1,2})[:.h](\d{2})$/.exec(t) || (/^\d{3,4}$/.test(t) ? /^(\d{1,2})(\d{2})$/.exec(t) : null);
  const minutes = m ? (Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : 0) : /^\d{1,2}$/.test(t) ? Number(t) : 0;
  return minutes || null;
};

// local calendar day, as <input type="date"> writes it
export const dayOf = (value) => { const d = new Date(value); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
export const clockOf = (value) => { const d = new Date(value); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export const atTime = (day, { h, m }) => { const [y, mo, d] = day.split('-').map(Number); return new Date(y, mo - 1, d, h, m); };
// an end that is not after its start belongs to the next day
export const endAfter = (start, time) => {
  const end = atTime(dayOf(start), time);
  if (end <= new Date(start)) end.setDate(end.getDate() + 1);
  return end;
};
