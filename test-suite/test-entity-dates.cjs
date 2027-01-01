/**
 * Date fields that name an entity, before Home Assistant has handed it over.
 *
 * Until the states arrive, an entity id such as input_datetime.next_day_off
 * resolves to itself, and the date parser's last resort turns unreadable text
 * into "now". The countdown then looked finished, so the ring drew 100% and
 * animated back once the real date arrived (issue #69). A date that isn't
 * ready must read as "not ready" instead.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-entity-dates-'));
const repoRoot = path.join(__dirname, '..');
execFileSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['tsc', 'src/services/CountdownService.ts', 'src/services/TemplateService.ts', 'src/utils/DateParser.ts',
   '--outDir', outDir, '--module', 'commonjs', '--target', 'es2020', '--skipLibCheck'],
  { cwd: repoRoot, stdio: 'pipe' }
);
const { CountdownService } = require(path.join(outDir, 'services', 'CountdownService.js'));
const { TemplateService, looksLikeEntityId } = require(path.join(outDir, 'services', 'TemplateService.js'));
const { DateParser } = require(path.join(outDir, 'utils', 'DateParser.js'));

const DAY = 24 * 3600 * 1000;
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

// Entity states as Home Assistant would hold them once they arrive.
const STATES = {
  'input_datetime.next_day_off': iso(10 * DAY),
  'input_datetime.previous_day_off': iso(-10 * DAY),
};

// resolveValue as the card's TemplateService behaves: an entity it has state
// for resolves to that state, anything else comes back as written.
const templates = (ready) => ({
  resolveValue: async (v) => (ready.includes(v) ? STATES[v] : v),
});

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const DAY_OFF = {
  mode: 'count_down',
  target_date: 'input_datetime.next_day_off',
  creation_date: 'input_datetime.previous_day_off',
};

(async () => {
  // The reported case: nothing has arrived yet.
  {
    const service = new CountdownService(templates([]), DateParser);
    await service.updateCountdown(DAY_OFF, null);
    const progress = await service.calculateProgress(DAY_OFF, null);
    check('Dates not ready: the countdown is not finished', service.isExpired() === false);
    check('Dates not ready: the ring starts empty, not full', progress === 0, `progress ${progress}`);
  }

  // Once both arrive, the same card shows the real value: halfway.
  {
    const service = new CountdownService(templates(Object.keys(STATES)), DateParser);
    await service.updateCountdown(DAY_OFF, null);
    const progress = await service.calculateProgress(DAY_OFF, null);
    check('Dates ready: the countdown runs', service.isExpired() === false);
    check('Dates ready: the ring shows the real progress', Math.abs(progress - 50) < 1, `progress ${progress.toFixed(1)}`);
  }

  // Only the end date has arrived: the ring may start at 0 and grow, never overshoot.
  {
    const service = new CountdownService(templates(['input_datetime.next_day_off']), DateParser);
    const progress = await service.calculateProgress(DAY_OFF, null);
    check('Start date not ready: the ring starts empty', progress === 0, `progress ${progress}`);
  }

  // hide_when_inactive must not hide a card just because its date is loading.
  {
    const service = new CountdownService(templates([]), DateParser);
    check('Dates not ready: hide_when_inactive keeps the card',
      (await service.isInactive({ ...DAY_OFF, hide_when_inactive: true })) === false);
  }

  // Plain dates never go through the entity path.
  {
    const service = new CountdownService(templates([]), DateParser);
    const config = { mode: 'count_down', target_date: iso(10 * DAY), creation_date: iso(-10 * DAY) };
    await service.updateCountdown(config, null);
    const progress = await service.calculateProgress(config, null);
    check('ISO dates: unaffected', Math.abs(progress - 50) < 1, `progress ${progress.toFixed(1)}`);
  }

  // A date without a time is midnight where the user is, not midnight UTC:
  // read as UTC, "2026-11-01" is still October 31 in America.
  {
    const originalTimezone = process.env.TZ;
    const wrong = [];
    for (const zone of ['America/Los_Angeles', 'America/New_York', 'Europe/Berlin', 'Australia/Sydney']) {
      process.env.TZ = zone;
      const parsed = new Date(DateParser.parseISODate('2026-11-01'));
      if (parsed.getTime() !== new Date(2026, 10, 1).getTime()) wrong.push(`${zone}: ${parsed.toString().slice(0, 21)}`);
    }
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
    check('Date only: starts at local midnight', wrong.length === 0, wrong.join(', '));
  }

  // A render can land while a pass awaits its date. It must still see the last
  // countdown, not zero: the card repaints only when the display changes, so a
  // "Starting..." drawn mid-pass stayed until the day rolled over (issue #71).
  {
    const service = new CountdownService(templates([]), DateParser);
    const config = { mode: 'count_down', target_date: iso(4 * DAY) };
    await service.updateCountdown(config, null);
    service.beginPass();
    const pass = service.updateCountdown(config, null);
    const midPass = service.getTimeRemaining().total;
    await pass;
    check('Mid-pass: the last countdown stays readable', midPass > 3 * DAY, `total ${midPass}`);
  }

  // An early return still clears the previous countdown, so a reused service
  // (the listy rows) never hands one row another's time.
  {
    const service = new CountdownService(templates([]), DateParser);
    await service.updateCountdown({ mode: 'count_down', target_date: iso(4 * DAY) }, null);
    service.beginPass();
    await service.updateCountdown({ mode: 'count_down' }, null);
    check('No target: the previous countdown is cleared', service.getTimeRemaining().total === 0);
  }

  check('Entity ids are recognised',
    looksLikeEntityId('input_datetime.next_day_off') && looksLikeEntityId('sensor.trip_2'));
  check('Dates and text are not',
    !looksLikeEntityId('2026-12-20T00:00:00.000Z') && !looksLikeEntityId('20.12.2026')
      && !looksLikeEntityId('Tea 1.5 cups') && !looksLikeEntityId(undefined));

  // The card watches an entity that hasn't arrived, so it recomputes when it does.
  {
    const ts = new TemplateService();
    ts.card = { hass: { states: {} } };
    ts.resolveStaticValue('input_datetime.next_day_off');
    check('A missing date entity is watched',
      ts.getEntityDependencies().entities.includes('input_datetime.next_day_off'));
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\nRESULTS: ${results.length - failed.length} passed, ${failed.length} failed`);
  assert.strictEqual(failed.length, 0, 'entity date handling broke');
})();
