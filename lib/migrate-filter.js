// Migration include/exclude rules for the dry-run (and later Step 4).
// Keep: on/after August 2026, school-related, and birthdays.
// Everything else before August 2026 is skipped.

const CUTOFF = '2026-08-01'; // inclusive: August 2026 onwards
const SCHOOL_CUTOFF = '2026-01-01'; // school + birthday items only from 2026 onwards

// Exact titles to exclude (case-insensitive, apostrophe-normalized).
const BLOCKED_TITLES = new Set([
  'george pontikis birthday',
  "willow's birthday!!!",
  "jasmine's birthday",
  'zoe gym',
  'christopher birthday - seb',
  "omar's bday - seb",
  "mihika's birthday",
  'seb assembly performance',
  'micah bday - ivy',
  'greyson bday party',
  "logan's birthday party",
  'school photos',
  'ivy - cross country',
  'ivy greek dance concert',
  'ivy - christiana bday party',
  "mary's 70th birthday",
  'gitlab epic tour melbourne',
  'luna groom',
  'school finishes at noon - spring term ends',
  'school resumes - summer term begins',
  'junior school house cross country 🏃',
  'seb: winter uniform & house colours',
  'family time (dnb)',
]);

function normalizeTitle(title) {
  return title.trim().toLowerCase().replace(/[\u2018\u2019]/g, "'");
}

function eventTitle(event) {
  return (event.summary || '').trim();
}

function isBlockedTitle(event) {
  return BLOCKED_TITLES.has(normalizeTitle(eventTitle(event)));
}

function eventStartYmd(event) {
  const s = event.start;
  if (!s) return null;
  const raw = s.date || s.dateTime;
  if (!raw) return null;
  return raw.slice(0, 10);
}

function isBirthday(event) {
  if (event.eventType === 'birthday') return true;
  const t = event.summary || '';
  return /\bbirthdays?\b|\bbday\b/i.test(t);
}

function isOneOffBirthdayParty(event) {
  if (event.recurrence && event.recurrence.length) return false;
  const t = eventTitle(event);
  if (!isBirthday(event)) return false;
  return /\bparty\b|\bdinner\b|\bdrinks\b|\bdaycay\b|\bcelebration\b/i.test(t);
}

function isSchoolRelated(event) {
  const t = event.summary || '';
  if (!t) return false;
  const patterns = [
    /\b(?:PE|HPE)\b/i,
    /\bpe uniform\b/i,
    /parent[-\s]?teacher/i,
    /\bmeet the teacher\b/i,
    /\bhomeroom\b/i,
    /\bcross country\b/i,
    /\bassembly\b/i,
    /\bexcursion\b/i,
    /\bschool\s*(?:photos?|tour|fees|holidays?|trip|finishes|resumes|welcome)\b/i,
    /\bafter school\b/i,
    /\bjunior school\b/i,
    /\bclass part(?:y|ies)\b/i,
    /\b(?:prep|kindergarten)\b.{0,40}\binterview\b/i,
    /\binterview\b.{0,40}\b(?:prep|kindergarten|Y\d|year\s*\d)\b/i,
    /\b(?:year|Y)\s*[0-9]\b/i,
    /\bterm\s+(?:ends|begins|starts)\b/i,
    /\borientation\b/i,
    /\benrol(?:ment|lment)\b/i,
    /\b(?:Ivy|Seb(?:astian)?)\b.{0,50}\b(?:PE|school|class|assembly|homeroom|photos?|sport|excursion|interview|concert|uniform)\b/i,
    /\b(?:PE|school|class|assembly|homeroom|photos?|sport|excursion)\b.{0,50}\b(?:Ivy|Seb(?:astian)?)\b/i,
    /Interview booking\s*-\s*Sebastian/i,
    /\bDulwich\b/i,
    /\bMLC\b|\bMethodist Ladies/i,
    /\bGenazzano\b/i,
    /\bAustralian International School\b/i,
  ];
  return patterns.some((p) => p.test(t));
}

// Recurring series: keep if it still has occurrences on/after the cutoff.
function seriesExtendsOnOrAfter(event, cutoff = CUTOFF) {
  const start = eventStartYmd(event);
  if (start && start >= cutoff) return true;

  const recurrence = event.recurrence || [];
  let sawUntil = false;
  let untilOnOrAfter = false;
  let sawCount = false;

  for (const line of recurrence) {
    if (!/^RRULE:/i.test(line)) continue;
    const until = /(?:^|;)UNTIL=([^;]+)/i.exec(line);
    const count = /(?:^|;)COUNT=([^;]+)/i.exec(line);
    if (until) {
      sawUntil = true;
      const u = until[1];
      if (u.length >= 8) {
        const d = `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`;
        if (d >= cutoff) untilOnOrAfter = true;
      }
    }
    if (count) sawCount = true;
  }

  if (untilOnOrAfter) return true;
  if (sawUntil && !untilOnOrAfter) return false; // ended before cutoff
  if (!sawUntil && !sawCount) return true; // open-ended — future instances exist
  // COUNT-only with a start before the cutoff: treat as historical.
  return !!(start && start >= cutoff);
}

function onOrAfterCutoff(event, cutoff = CUTOFF) {
  if (event.recurrence && event.recurrence.length) {
    return seriesExtendsOnOrAfter(event, cutoff);
  }
  const start = eventStartYmd(event);
  return !!(start && start >= cutoff);
}

function onOrAfterSchoolCutoff(event, cutoff = SCHOOL_CUTOFF) {
  if (event.recurrence && event.recurrence.length) {
    return seriesExtendsOnOrAfter(event, cutoff);
  }
  const start = eventStartYmd(event);
  return !!(start && start >= cutoff);
}

/**
 * Decide migrate vs skip/hide for filter purposes (date / school / birthday).
 * Pre-cutoff events that aren't school/birthday are hidden (not listed as skips).
 */
function dateSchoolBirthdayDecision(event, cutoff = CUTOFF) {
  if (isBlockedTitle(event)) {
    return { hide: true, skip: true, keepReason: null };
  }
  if (isBirthday(event)) {
    if (!onOrAfterSchoolCutoff(event)) {
      return { hide: true, skip: true, keepReason: null };
    }
    return { hide: false, skip: false, keepReason: 'birthday' };
  }
  if (isSchoolRelated(event)) {
    if (!onOrAfterSchoolCutoff(event)) {
      return { hide: true, skip: true, keepReason: null };
    }
    return { hide: false, skip: false, keepReason: 'school-related' };
  }
  if (onOrAfterCutoff(event, cutoff)) {
    const recurring = !!(event.recurrence && event.recurrence.length);
    return {
      hide: false,
      skip: false,
      keepReason: recurring
        ? 'recurring series continues into/after August 2026'
        : 'on or after August 2026',
    };
  }
  return { hide: true, skip: true, keepReason: null };
}

module.exports = {
  CUTOFF,
  SCHOOL_CUTOFF,
  BLOCKED_TITLES,
  isBlockedTitle,
  isBirthday,
  isOneOffBirthdayParty,
  isSchoolRelated,
  onOrAfterCutoff,
  onOrAfterSchoolCutoff,
  dateSchoolBirthdayDecision,
};
