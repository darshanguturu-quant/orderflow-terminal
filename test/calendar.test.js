'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { NSE_CALENDAR, NSE_HOLIDAYS, getMarketStatus, applyHolidayOverrides } = require('../src/market/hours');
const { sessionDay, resetSessionDayMemo } = require('../src/engine/live-path');

const at = s => new Date(`${s}+05:30`);

test('every calendar year records its source and lists only weekdays of that year, in order', () => {
  for (const [year, entry] of Object.entries(NSE_CALENDAR)) {
    assert.ok(entry.source && entry.verification, `${year} needs source and verification`);
    const dates = Object.keys(entry.holidays);
    assert.deepEqual(dates, [...dates].sort(), `${year} is out of order`);
    for (const d of dates) {
      assert.match(d, new RegExp(`^${year}-\\d{2}-\\d{2}$`));
      assert.equal(new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10), d, `${d} is not a date`);
      assert.ok(![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()), `${d} is a weekend`);
    }
  }
});

test('2027 holidays close the market and the days around them trade', () => {
  assert.equal(Object.keys(NSE_CALENDAR[2027].holidays).length, 10);
  for (const d of Object.keys(NSE_CALENDAR[2027].holidays)) {
    assert.equal(getMarketStatus(at(`${d}T11:00:00`)).phase, 'HOLIDAY', d);
  }
  assert.equal(getMarketStatus(at('2027-01-27T11:00:00')).open, true);
  // Wed 14 and Thu 15 April are both closed: Tuesday evening points at Friday
  assert.equal(getMarketStatus(at('2027-04-13T16:00:00')).targetTimeText, 'Fri 09:15 IST');
  assert.equal(sessionDay(at('2027-04-15T11:00:00').getTime()), '2027-04-13');
});

test('a mid-year holiday can be added and a listed one cancelled without a code change', t => {
  t.after(() => {
    applyHolidayOverrides({ extra: '2027-05-17', cancelled: '2027-02-18' });
    resetSessionDayMemo();
  });
  const noon = at('2027-02-18T11:00:00');
  assert.equal(getMarketStatus(noon).open, true);
  assert.equal(sessionDay(noon.getTime()), '2027-02-18');
  const out = applyHolidayOverrides({ extra: '2027-02-18, 2027-02-30,soon', cancelled: ['2027-05-17'] });
  resetSessionDayMemo();
  assert.deepEqual(out, { added: ['2027-02-18'], cancelled: ['2027-05-17'], invalid: ['2027-02-30', 'soon'] });
  assert.equal(getMarketStatus(noon).phase, 'HOLIDAY');
  assert.equal(sessionDay(noon.getTime()), '2027-02-17');
  assert.equal(getMarketStatus(at('2027-05-17T11:00:00')).open, true);
});

test('the page gets the same overrides as the server', async t => {
  const { createDashboardServer } = require('../src/server/server');
  process.env.NSE_EXTRA_HOLIDAYS = '2027-02-18</script>,2027-02-19';
  t.after(() => delete process.env.NSE_EXTRA_HOLIDAYS);
  const { server } = createDashboardServer({});
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const src = await (await fetch(`http://127.0.0.1:${server.address().port}/market-hours.js`)).text();
  assert.ok(!src.includes('</script>'));
  const page = { Intl, Date };
  vm.createContext(page);
  vm.runInContext(src, page);
  assert.equal(page.NSEMarketHours.getMarketStatus(at('2027-02-19T11:00:00')).phase, 'HOLIDAY');
});

test('the service applies NSE_EXTRA_HOLIDAYS from its .env', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-cal-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, 'NSE_EXTRA_HOLIDAYS=2027-07-06\n');
  delete process.env.NSE_EXTRA_HOLIDAYS;
  const { TredyeFlowService } = require('../src/service/flow-service');
  const service = new TredyeFlowService({ demo: true, envPath, dbPath: path.join(dir, 'c.db') });
  t.after(() => {
    service.stop();
    delete process.env.NSE_EXTRA_HOLIDAYS;
    NSE_HOLIDAYS.delete('2027-07-06');
    resetSessionDayMemo();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(getMarketStatus(at('2027-07-06T11:00:00')).phase, 'HOLIDAY');
});
