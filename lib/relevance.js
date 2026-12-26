// Which announcements a debate reads: the ones that can change the case first, not simply the newest. NSE gives every filing a category, so the order comes from fixed rules and no model is asked.
export const ANNOUNCEMENTS_KEPT = 8;
// At most this many of one category (a filing that can end the case is always let in), so a run of order wins or shareholder notices does not take every place.
const SAME_KIND = 2;
const DAY = 86_400_000;
// One level of weight is lost over this many days: an important filing of four months ago ranks with a middling one of today.
const LEVEL_DAYS = 120;
const DEFAULT_WEIGHT = 2;

// The first rule that fits the category decides. 5 = can end the case on its own, 1 = says nothing about the business.
const WEIGHTS = [
  [5, /fraud|forensic|insolvency|resignation of statutory auditor|delayed\/non-submission|closure of operations/i],
  [4, /change in auditors|orders? passed|litigation|key licenses|disruption of operations|strikes|rescission|postponement|clarification- financial results/i],
  [4, /credit rating|orders?\/contracts?|order\(s\)\/contract\(s\)|acquisition|amalgamation|demerger|scheme of arrangement|restructuring|sale or disposal|disinvestment|open offer|changed regulatory/i],
  [1, /esop|options to purchase|committee meeting|amendment|address change|company secretary|trading plan|struct\w* digital|corrigendum|addendum|registrar|corporate governance|extension of annual|spurt in volume|price movement|authorised capital/i],
  [3, /buyback|buy back|qualified institutional|rights issue|preferential|issue of securities|offer for sale|capacity addition|commencement of commercial|change in management|material issue|guarantees|stock split|bonus|monthly business|product launch|new line|tie up|agreements|deviation|related party|integrated filing/i],
  [1.5, /shareholders meeting|allotment of securities|monitoring agency|record date|appointment|cessation|retirement|investor presentation|news verification|rumour verification/i],
];
// Words that make a filing important whatever its category says.
const ALARM = /\b(fraud|insolvency|forensic|downgrad\w*|raid|search and seizure|show cause|import alert|warning letter|explosion|fire (?:at|in|incident)|shut ?down|suspension of (?:operations|production))\b/i;
const RESULTS = /financial results/i;

const categoryOf = (row) => String(row.evidence?.category || String(row.title || '').split(': ').slice(1).join(': ') || '').trim();
const textOf = (row) => (String(row.title || '') + ' ' + String(row.excerpt || '')).replace(/\s+/g, ' ').trim();

export function weightOf(row) {
  const category = categoryOf(row);
  const text = textOf(row);
  const found = WEIGHTS.find(([, rule]) => rule.test(category));
  let weight = found ? found[0] : DEFAULT_WEIGHT;
  if (/board meeting/i.test(category)) weight = RESULTS.test(text) ? 4 : 2.5;
  return ALARM.test(text) ? Math.max(weight, 4.5) : weight;
}

// rows: the announcements still young enough to be read, each with published_at. Returns at most `kept`, newest first; `same_kind_not_shown` on a filing says how many more of its category there were.
export function chooseAnnouncements(rows, now = Date.now(), kept = ANNOUNCEMENTS_KEPT) {
  const time = (row) => new Date(row.published_at || row.retrieved_at || 0).getTime() || 0;
  const newest = [...rows].sort((a, b) => time(b) - time(a));
  // The same notice filed again: same words in the same category, whatever the day. The newest stands. A bare "has informed the Exchange about ..." line can stand for two events, so only the same day counts for it.
  const seen = new Set();
  const single = newest.filter((row) => {
    const words = String(row.excerpt || row.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const dated = /\d/.test(words);
    const key = categoryOf(row).toLowerCase() + '|' + words + (dated ? '' : '|' + Math.floor(time(row) / DAY));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const ranked = single.map((row) => ({ row, score: weightOf(row) - Math.max(0, now - time(row)) / (LEVEL_DAYS * DAY) })).sort((a, b) => b.score - a.score || time(b.row) - time(a.row));
  const perKind = new Map();
  const first = [];
  const spare = [];
  for (const { row } of ranked) {
    const kind = categoryOf(row).toLowerCase();
    const used = perKind.get(kind) || 0;
    (used < SAME_KIND || weightOf(row) >= 4.5 ? first : spare).push(row);
    perKind.set(kind, used + 1);
  }
  const chosen = [...first, ...spare].slice(0, kept).sort((a, b) => time(b) - time(a));
  const shown = new Map();
  for (const row of chosen) shown.set(categoryOf(row).toLowerCase(), (shown.get(categoryOf(row).toLowerCase()) || 0) + 1);
  const told = new Set();
  return chosen.map((row) => {
    const kind = categoryOf(row).toLowerCase();
    const more = perKind.get(kind) - shown.get(kind);
    if (more <= 0 || told.has(kind)) return row;
    told.add(kind);
    return { ...row, evidence: { ...(row.evidence || {}), same_kind_not_shown: more } };
  });
}
