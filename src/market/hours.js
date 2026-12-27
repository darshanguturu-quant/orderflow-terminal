(function (root) {
  'use strict';

  const IST_TIMEZONE = 'Asia/Kolkata';
  const IST_OFFSET_MS = 330 * 60 * 1000;

  /*
   * NSE equity and equity-derivatives trading holidays, one entry per year. Weekend holidays are
   * left out: weekends are closed anyway. To add a year, copy an entry from the exchange circular,
   * record where the dates came from, and run test/calendar.test.js (docs/MARKET_CALENDAR.md).
   * Holidays announced mid-year need no code change: NSE_EXTRA_HOLIDAYS / NSE_CANCELLED_HOLIDAYS.
   * Special sessions (Muhurat trading) are not modelled: the day counts as closed.
   */
  const NSE_CALENDAR = {
    2026: {
      source: 'carried over from the upstream repository',
      verification: 'not re-verified against an exchange circular',
      holidays: {
        '2026-01-26': 'Republic Day',
        '2026-03-03': 'Holi',
        '2026-03-26': 'Sri Ram Navami',
        '2026-03-31': 'Mahavir Jayanti',
        '2026-04-03': 'Good Friday',
        '2026-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
        '2026-05-01': 'Maharashtra Day',
        '2026-05-27': 'Bakri Id',
        '2026-06-26': 'Muharram',
        '2026-09-14': 'Ganesh Chaturthi',
        '2026-10-02': 'Mahatma Gandhi Jayanti',
        '2026-10-20': 'Dussehra',
        '2026-11-10': 'Diwali-Balipratipada',
        '2026-11-24': 'Gurunanak Jayanti',
        '2026-12-25': 'Christmas',
      },
    },
    2027: {
      source: 'NSE circular NSE/CMTR/78111 dated 2026-12-22; https://zerodha.com/marketintel/holiday-calendar/',
      verification:
        'retrieved 2026-12-27: Zerodha calendar read in full and matched against a search extract of the circular; the circular PDF itself could not be opened',
      holidays: {
        '2027-01-26': 'Republic Day',
        '2027-03-10': 'Id-Ul-Fitr (Ramadan Eid)',
        '2027-03-22': 'Holi',
        '2027-03-26': 'Good Friday',
        '2027-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
        '2027-04-15': 'Shri Ram Navami',
        '2027-04-19': 'Shri Mahavir Jayanti',
        '2027-05-17': 'Bakri Id',
        '2027-06-16': 'Muharram',
        '2027-10-29': 'Diwali Laxmi Pujan (Muhurat session, not modelled)',
      },
    },
  };

  const NSE_HOLIDAYS = new Set(Object.values(NSE_CALENDAR).flatMap(y => Object.keys(y.holidays)));

  // years with a calendar; in any other year holidays cannot be recognised
  const HOLIDAY_YEARS = new Set(Object.keys(NSE_CALENDAR));

  const isDate = d => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const ms = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(d);
  };

  /** "2027-02-18, 2027-03-11" or an array → { good, bad } */
  function parseDates(list) {
    const items = (Array.isArray(list) ? list : String(list || '').split(',')).map(d => String(d).trim()).filter(Boolean);
    return { good: items.filter(isDate), bad: items.filter(d => !isDate(d)) };
  }

  /** Apply mid-year changes on top of the listed calendar. Invalid dates are returned, not applied. */
  function applyHolidayOverrides({ extra, cancelled } = {}) {
    const add = parseDates(extra);
    const drop = parseDates(cancelled);
    for (const d of add.good) NSE_HOLIDAYS.add(d);
    for (const d of drop.good) NSE_HOLIDAYS.delete(d);
    return { added: add.good, cancelled: drop.good, invalid: [...add.bad, ...drop.bad] };
  }

  const istFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function getISTParts(date = new Date()) {
    const parts = {};
    for (const p of istFormatter.formatToParts(date)) {
      parts[p.type] = p.value;
    }
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    const hour = Number(parts.hour === '24' ? 0 : parts.hour);
    const minute = Number(parts.minute);
    const second = Number(parts.second);
    const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
    const minutesOfDay = hour * 60 + minute;
    const secondsOfDay = minutesOfDay * 60 + second;
    return {
      year,
      month,
      day,
      dateStr,
      weekday: parts.weekday,
      hour,
      minute,
      second,
      minutesOfDay,
      secondsOfDay,
      timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')} IST`,
      shortTimeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} IST`,
    };
  }

  function istWallToMs(year, month, day, hour = 0, minute = 0, second = 0) {
    return Date.UTC(year, month - 1, day, hour, minute, second) - IST_OFFSET_MS;
  }

  function isTradingISTDay(weekday, dateStr) {
    return weekday !== 'Sat' && weekday !== 'Sun' && !NSE_HOLIDAYS.has(dateStr);
  }

  function findNextTradingOpen(istParts) {
    const startWallUtc = Date.UTC(istParts.year, istParts.month - 1, istParts.day);
    for (let offset = 1; offset <= 14; offset++) {
      const candidateIstMidnight = new Date(startWallUtc + offset * 86400000 - IST_OFFSET_MS);
      const cand = getISTParts(candidateIstMidnight);
      if (isTradingISTDay(cand.weekday, cand.dateStr)) {
        return {
          ms: istWallToMs(cand.year, cand.month, cand.day, 9, 15, 0),
          weekday: cand.weekday,
          dateStr: cand.dateStr,
        };
      }
    }
    return {
      ms: istWallToMs(istParts.year, istParts.month, istParts.day + 1, 9, 15, 0),
      weekday: istParts.weekday,
      dateStr: istParts.dateStr,
    };
  }

  function formatCountdown(remainingMs) {
    const ms = Math.max(0, Number(remainingMs) || 0);
    const totalSec = Math.ceil(ms / 1000);
    if (totalSec <= 0) return '0s';
    if (totalSec < 60) return `${totalSec}s`;

    const totalMin = Math.ceil(totalSec / 60);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;

    if (days > 0) return `${days}d ${hours}h ${mins}m`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }

  function getMarketStatus(date = new Date()) {
    const now = date instanceof Date ? date : new Date(date);
    const ist = getISTParts(now);
    const isWeekend = ist.weekday === 'Sat' || ist.weekday === 'Sun';
    const isHoliday = NSE_HOLIDAYS.has(ist.dateStr);
    const isTradingDay = !isWeekend && !isHoliday;
    const preOpenSec = 9 * 3600;           // 09:00:00 IST
    const openSec = 9 * 3600 + 15 * 60;    // 09:15:00 IST
    const closeSec = 15 * 3600 + 30 * 60;  // 15:30:00 IST

    let phase = 'CLOSED';
    let open = false;
    if (isTradingDay) {
      if (ist.secondsOfDay >= openSec && ist.secondsOfDay < closeSec) {
        phase = 'LIVE';
        open = true;
      } else if (ist.secondsOfDay >= preOpenSec && ist.secondsOfDay < openSec) {
        phase = 'PRE_OPEN';
      } else if (ist.secondsOfDay < preOpenSec) {
        phase = 'BEFORE_OPEN';
      } else {
        phase = 'AFTER_CLOSE';
      }
    } else if (isHoliday) {
      phase = 'HOLIDAY';
    } else {
      phase = 'WEEKEND';
    }

    let nextEventMs = 0;
    let targetTimeText = '';
    if (open) {
      nextEventMs = istWallToMs(ist.year, ist.month, ist.day, 15, 30, 0);
      targetTimeText = 'Today 15:30 IST';
    } else if (isTradingDay && ist.secondsOfDay < openSec) {
      nextEventMs = istWallToMs(ist.year, ist.month, ist.day, 9, 15, 0);
      targetTimeText = 'Today 09:15 IST';
    } else {
      const nxt = findNextTradingOpen(ist);
      nextEventMs = nxt.ms;
      targetTimeText = `${nxt.weekday} 09:15 IST`;
    }

    const remainingMs = Math.max(0, nextEventMs - now.getTime());
    const statusLabel = open ? 'Open' : 'Closed';
    const countdownAction = open ? 'closes' : 'opens';
    const countdownText = formatCountdown(remainingMs);
    const shortText = `${statusLabel} · ${countdownAction} ${countdownText}`;
    const detailText = `NSE ${statusLabel} · ${countdownAction} in ${countdownText} (${targetTimeText})`;

    return {
      open,
      phase,
      ist,
      isTradingDay,
      holidayCalendarCovered: HOLIDAY_YEARS.has(String(ist.year)),
      sessionWindow: '09:15–15:30 IST',
      statusLabel,
      countdownAction,
      countdownText,
      shortText,
      targetTimeText,
      detailText,
      nextEventMs,
      remainingMs,
    };
  }

  // constructing an Intl formatter costs far more than using one, and this runs for every order block
  const istTimeFormatter = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  function formatISTTime(unixSecOrMs) {
    if (!unixSecOrMs) return '—';
    const ms = unixSecOrMs < 1e11 ? unixSecOrMs * 1000 : unixSecOrMs;
    // format() throws on an invalid date, where toLocaleTimeString returned this text
    return Number.isFinite(new Date(ms).getTime()) ? istTimeFormatter.format(ms) : 'Invalid Date';
  }

  const api = {
    NSE_HOLIDAYS,
    NSE_CALENDAR,
    applyHolidayOverrides,
    getISTParts,
    getMarketStatus,
    formatISTTime,
    formatCountdown,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.NSEMarketHours = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
