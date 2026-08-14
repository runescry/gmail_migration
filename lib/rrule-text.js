// Turn an RRULE string into plain English for the dry-run review screen,
// e.g. "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261231T235959Z"
//   -> "weekly on Mondays until 31 Dec 2026".
// Unknown/exotic rules fall back to the raw RRULE so nothing is hidden.

const DAY_NAMES = {
  MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday',
  FR: 'Friday', SA: 'Saturday', SU: 'Sunday',
};
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function ordinal(n) {
  const abs = Math.abs(n);
  const suffix =
    abs % 10 === 1 && abs % 100 !== 11 ? 'st'
    : abs % 10 === 2 && abs % 100 !== 12 ? 'nd'
    : abs % 10 === 3 && abs % 100 !== 13 ? 'rd'
    : 'th';
  return n === -1 ? 'last' : n < 0 ? `${abs}${suffix}-to-last` : `${abs}${suffix}`;
}

function listJoin(items) {
  if (items.length <= 1) return items.join('');
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

function parseUntil(until) {
  // UNTIL is like 20261231 or 20261231T235959Z
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(until);
  if (!m) return until;
  return `${parseInt(m[3], 10)} ${MONTH_NAMES[parseInt(m[2], 10) - 1]} ${m[1]}`;
}

// byday entries are like "MO" or "2TU" (2nd Tuesday) or "-1FR" (last Friday)
function parseByday(entry) {
  const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(entry);
  if (!m) return { pos: null, day: entry };
  return { pos: m[1] ? parseInt(m[1], 10) : null, day: m[2] };
}

function rruleToText(rruleLine) {
  try {
    const rule = rruleLine.replace(/^RRULE:/i, '');
    const parts = {};
    for (const kv of rule.split(';')) {
      const [k, v] = kv.split('=');
      if (k) parts[k.toUpperCase()] = v;
    }
    const freq = parts.FREQ;
    if (!freq) return rruleLine;
    const interval = parseInt(parts.INTERVAL || '1', 10);

    const unitByFreq = { DAILY: 'day', WEEKLY: 'week', MONTHLY: 'month', YEARLY: 'year' };
    const simpleByFreq = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly' };
    if (!unitByFreq[freq]) return rruleLine;

    let text =
      interval === 1 ? simpleByFreq[freq] : `every ${interval} ${unitByFreq[freq]}s`;

    if (parts.BYDAY) {
      const bydays = parts.BYDAY.split(',').map(parseByday);
      if (freq === 'WEEKLY' || freq === 'DAILY') {
        text += ` on ${listJoin(bydays.map((b) => DAY_NAMES[b.day] + 's'))}`;
      } else {
        // monthly/yearly: positions matter, e.g. "on the 2nd Tuesday"
        text += ` on the ${listJoin(
          bydays.map((b) =>
            b.pos !== null ? `${ordinal(b.pos)} ${DAY_NAMES[b.day]}` : DAY_NAMES[b.day] + 's'
          )
        )}`;
      }
    }
    if (parts.BYMONTHDAY) {
      const days = parts.BYMONTHDAY.split(',').map((d) => ordinal(parseInt(d, 10)));
      text += ` on the ${listJoin(days)}`;
    }
    if (parts.BYMONTH && freq === 'YEARLY') {
      const months = parts.BYMONTH.split(',').map((m) => MONTH_NAMES[parseInt(m, 10) - 1]);
      text += ` in ${listJoin(months)}`;
    }
    if (parts.UNTIL) text += ` until ${parseUntil(parts.UNTIL)}`;
    else if (parts.COUNT) text += `, ${parts.COUNT} times`;
    else text += ', forever';

    return text;
  } catch {
    return rruleLine;
  }
}

// A recurring master's `recurrence` array can hold RRULE / RDATE / EXDATE
// lines. Summarise the whole array.
function recurrenceToText(recurrence) {
  const rrules = recurrence.filter((l) => /^RRULE/i.test(l));
  const exdates = recurrence.filter((l) => /^EXDATE/i.test(l));
  const rdates = recurrence.filter((l) => /^RDATE/i.test(l));
  const bits = rrules.map(rruleToText);
  if (rdates.length) bits.push('plus extra listed dates');
  if (exdates.length) bits.push('with some dates excluded');
  return bits.join('; ') || recurrence.join('; ');
}

module.exports = { rruleToText, recurrenceToText };
