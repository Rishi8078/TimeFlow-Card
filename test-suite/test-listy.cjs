/**
 * Multi-timer list tests (the 'listy' style).
 *
 * These cover the part of the feature that can be verified without owning an
 * Echo or a Nest Hub: turning one entity's attributes into one row per timer.
 * The fixtures below are the shapes the two integrations publish - Alexa's
 * sorted_active/sorted_all JSON and ha-google-home's timers list - so a change
 * to either parser shows up here rather than on someone's dashboard.
 *
 * Deliberately separate from test-alexa-timer.cjs: that file pins down the
 * single-timer selection and its static caches, which parseAllTimers does not
 * share.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-listy-'));
const repoRoot = path.join(__dirname, '..');
execFileSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['tsc', 'src/services/Timer.ts', 'src/services/CountdownService.ts', 'src/utils/CountdownTemplate.ts', 'src/utils/DateParser.ts', '--outDir', outDir,
   '--module', 'commonjs', '--target', 'es2020', '--skipLibCheck'],
  { cwd: repoRoot, stdio: 'pipe' }
);
const { TimerEntityService } = require(path.join(outDir, 'services', 'Timer.js'));
const { CountdownService, primaryDisplayUnit, listyRowLook } = require(path.join(outDir, 'services', 'CountdownService.js'));
const { ConfigValidator } = require(path.join(outDir, 'utils', 'ConfigValidator.js'));
const { DateParser } = require(path.join(outDir, 'utils', 'DateParser.js'));
const {
  combineCountdownEntries,
  countdownEntriesEqual,
  parseCountdownTemplate,
} = require(path.join(outDir, 'utils', 'CountdownTemplate.js'));

const ALEXA = 'sensor.kitchen_next_timer';
const GOOGLE = 'sensor.bedroom_speaker_timers';
const VOICE = 'assist_satellite.portal_mini';

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// ── Fixtures ────────────────────────────────────────────────────────────────

/** One entry as it appears inside Alexa's sorted_active / sorted_all arrays. */
function alexaTimer(id, label, status, remainingMs, triggerTime, originalMs) {
  return {
    id,
    timerLabel: label,
    status,
    remainingTime: remainingMs,
    triggerTime,
    originalDurationInMillis: originalMs !== undefined ? originalMs : remainingMs,
  };
}

function alexaEntity(active, all, friendly = 'Kitchen Next Timer') {
  return {
    state: 'unavailable',
    attributes: {
      friendly_name: friendly,
      sorted_active: JSON.stringify(active),
      sorted_all: JSON.stringify(all !== undefined ? all : active),
      total_active: active.length,
      total_all: (all !== undefined ? all : active).length,
    },
  };
}

function googleEntity(timers, friendly = 'Bedroom speaker timers') {
  return { state: 'unavailable', attributes: { friendly_name: friendly, timers } };
}

/** A Voice Satellite entity: timers ride in active_timers, idle keeps the key. */
function voiceEntity(active_timers, friendly = 'Portal mini') {
  return { state: 'idle', attributes: { friendly_name: friendly, active_timers, last_timer_event: null } };
}

/** One entry of active_timers, as the integration writes it. */
function voiceTimer(id, name, totalSeconds, startedAtSec, spokenSeconds, isActive = true) {
  const spoken = spokenSeconds === undefined ? totalSeconds : spokenSeconds;
  return {
    id,
    name,
    total_seconds: totalSeconds,
    started_at: startedAtSec,
    is_active: isActive,
    start_hours: Math.floor(spoken / 3600),
    start_minutes: Math.floor((spoken % 3600) / 60),
    start_seconds: spoken % 60,
    pipeline_id: '01ktvdszszrx6trwahx9w801pn',
  };
}

/** Minimal hass stub: the services only ever read hass.states. */
function hassWith(states) {
  return { states };
}

// ── Dynamic countdown parsing and combination ───────────────────────────────

{
  const single = parseCountdownTemplate('[{"title":"Birthday","target_date":"2099-06-12"}]');
  check('Dynamic entries: parses one date countdown', single.length === 1 && single[0].title === 'Birthday');
  check('Dynamic entries: rejects impossible date-only and ISO datetime values',
    parseCountdownTemplate(JSON.stringify([
      { target_date: '2026-02-30' },
      { target_date: '2026-02-30T12:00:00Z' },
    ])).length === 0);
  const validDates = parseCountdownTemplate(JSON.stringify([
    { title: 'Date-only', target_date: '2028-02-29' },
    { title: 'Timezone-aware', target_date: '2026-10-20T12:30:00+02:00' },
  ]));
  check('Dynamic entries: accepts valid date-only and timezone-aware values',
    validDates.length === 2
      && validDates[0].target_date === '2028-02-29'
      && validDates[1].target_date === '2026-10-20T12:30:00+02:00');

  // Home Assistant's render_template subscription delivers JSON output as a native array.
  const native = parseCountdownTemplate([
    { title: 'Native', target_date: '2099-06-12', header_icon: 'mdi:cake-variant' },
    { title: 'No source' },
    'text',
  ]);
  check('Dynamic entries: accepts a native array and filters invalid members',
    native.length === 1 && native[0].title === 'Native' && native[0].header_icon === 'mdi:cake-variant');
  check('Dynamic entries: a native non-array result is ignored',
    parseCountdownTemplate({ title: 'x', target_date: '2099-06-12' }).length === 0
      && parseCountdownTemplate(42).length === 0
      && parseCountdownTemplate(null).length === 0);

  const multiple = parseCountdownTemplate(
    '[{"title":"First","target_date":"2099-06-12"},{"title":"Second","timer_entity":"timer.second"}]'
  );
  check('Dynamic entries: parses multiple supported sources', multiple.length === 2);
  check('Dynamic entries: keeps date and timer entity sources',
    multiple[0].target_date === '2099-06-12' && multiple[1].timer_entity === 'timer.second');

  for (const output of ['', ' \n\t', '{malformed']) {
    check(`Dynamic entries: empty or malformed output is ignored (${JSON.stringify(output)})`,
      parseCountdownTemplate(output).length === 0);
  }

  for (const output of [
    '{}', '"text"', '42', 'true', 'null',
    '[null]', '[1,"text",false]', '[[]]', '[[{"target_date":"2099-06-12"}]]',
    '[{"title":"No source"}]', '[{"timer_entity":"not an entity"}]',
    '[{"timer_entity":"not an entity","target_date":"2099-06-12"}]',
  ]) {
    check(`Dynamic entries: rejects invalid JSON values or members (${output})`,
      parseCountdownTemplate(output).length === 0);
  }

  const optional = parseCountdownTemplate(JSON.stringify([{
    title: 'Birthday',
    target_date: '2099-06-12',
    mode: 'count_down',
    creation_date: '2099-01-01',
    count_up_goal_date: '2099-12-31',
    count_up_cycle: '30d',
    subtitle: 'Turning another year older',
    expired_text: 'Happy birthday!',
    header_icon: 'mdi:cake-variant',
    header_icon_color: '#ffffff',
    header_icon_background: '#ff00ff',
    background_color: '#000000',
    text_color: '#ffffff',
    progress_color: '#00ff00',
  }]));
  check('Dynamic entries: preserves supported optional fields',
    optional.length === 1
      && optional[0].header_icon === 'mdi:cake-variant'
      && optional[0].subtitle === 'Turning another year older'
      && optional[0].progress_color === '#00ff00');

  check('Dynamic entries: filters entries with invalid optional field types',
    parseCountdownTemplate('[{"target_date":"2099-06-12","mode":"invalid"}]').length === 0);

  const staticEntries = [{ title: 'Manual', target_date: '2099-01-01' }];
  const generatedEntries = parseCountdownTemplate('[{"title":"Generated","target_date":"2099-06-12"}]');
  const staticOnly = combineCountdownEntries(staticEntries, []);
  const dynamicOnly = combineCountdownEntries(undefined, generatedEntries);
  const both = combineCountdownEntries(staticEntries, generatedEntries);
  check('Dynamic entries: static-only, dynamic-only, and combined lists are supported',
    staticOnly.length === 1 && dynamicOnly.length === 1 && both.length === 2);
  check('Dynamic entries: manual countdowns precede generated entries',
    both[0].title === 'Manual' && both[1].title === 'Generated');
  check('Dynamic entries: empty or malformed output keeps static countdowns',
    combineCountdownEntries(staticEntries, parseCountdownTemplate('')).length === 1
      && combineCountdownEntries(staticEntries, parseCountdownTemplate('{')).length === 1);
  check('Dynamic entries: combining does not mutate the static configuration',
    staticEntries.length === 1 && staticEntries[0].title === 'Manual' && both !== staticEntries);
  check('Dynamic entries: unchanged parsed values compare equal',
    countdownEntriesEqual(generatedEntries, parseCountdownTemplate('[{"title":"Generated","target_date":"2099-06-12"}]')));
  check('Dynamic entries: changed parsed values compare unequal',
    !countdownEntriesEqual(generatedEntries, parseCountdownTemplate('[{"title":"Changed","target_date":"2099-06-12"}]')));
}

// ── Dynamic countdown validation ────────────────────────────────────────────

{
  const dynamic = { type: 'custom:timeflow-card', style: 'listy', countdowns_template: '{{ [] | tojson }}' };
  const blank = { ...dynamic, countdowns_template: ' \n ' };
  const otherStyle = { type: 'custom:timeflow-card', style: 'classic', countdowns_template: '{{ [] | tojson }}' };
  const staticList = { type: 'custom:timeflow-card', style: 'listy', countdowns: [{ target_date: '2099-01-01' }] };
  check('Validation: a non-empty dynamic template satisfies listy source requirement',
    ConfigValidator.validateConfig(dynamic).isValid);
  check('Validation: an empty dynamic template does not satisfy listy source requirement',
    !ConfigValidator.validateConfig(blank).isValid);
  check('Validation: dynamic templates do not satisfy other styles source requirement',
    !ConfigValidator.validateConfig(otherStyle).isValid);
  check('Validation: existing static listy countdown configuration remains valid',
    ConfigValidator.validateConfig(staticList).isValid);
  check('Validation: existing date countdown configuration remains valid',
    ConfigValidator.validateConfig({ type: 'custom:timeflow-card', target_date: '2099-01-01' }).isValid);
}

// ── Alexa ───────────────────────────────────────────────────────────────────

{
  const now = Date.now();
  const entity = alexaEntity([
    alexaTimer('a1', 'Pasta', 'ON', 300000, now + 300000, 600000),
    alexaTimer('a2', 'Bread', 'ON', 60000, now + 60000, 900000),
  ]);
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: entity }));

  check('Alexa: two active timers produce two rows', timers.length === 2, `got ${timers.length}`);
  check(
    'Alexa: labels survive the expansion',
    timers.map((t) => t.userDefinedLabel).sort().join(',') === 'Bread,Pasta',
    timers.map((t) => t.userDefinedLabel).join(',')
  );

  const bread = timers.find((t) => t.userDefinedLabel === 'Bread');
  check('Alexa: remaining counts down to triggerTime', Math.abs(bread.remaining - 60) <= 1, `${bread.remaining}s`);
  check('Alexa: progress uses the original duration', Math.round(bread.progress) === 93, `${bread.progress}%`);
  check('Alexa: running timer is active and not finished', bread.isActive && !bread.finished && !bread.isPaused);
  check('Alexa: rows carry their identity', bread.timerId === 'a2' && bread.entityId === ALEXA, bread.timerId);
  check('Alexa: device name is derived from the entity', bread.deviceName === 'Kitchen', bread.deviceName);
}

{
  // #68: a German install names the sensor "Nächster Timer"; the registry's
  // translation_key is what still says it is an Alexa timer.
  const DE = 'sensor.kueche_nachster_timer';
  const now = Date.now();
  const hass = {
    states: { [DE]: alexaEntity([alexaTimer('a1', 'Tee', 'ON', 60000, now + 60000, 300000)], undefined, 'Küche Nächster Timer') },
    entities: {
      [DE]: { platform: 'alexa_media', translation_key: 'next_timer', device_id: 'echo1' },
      'sensor.kueche_next_alarm': { platform: 'alexa_media', translation_key: 'next_alarm' },
    },
    devices: { echo1: { name: 'Küche', name_by_user: null } },
  };
  check('Alexa: a localized sensor is recognised', TimerEntityService.isAlexaTimer(DE, hass));
  check('Alexa: an Alexa alarm sensor is not a timer', !TimerEntityService.isAlexaTimer('sensor.kueche_next_alarm', hass));
  check('Alexa: a localized sensor is discovered', TimerEntityService.discoverAlexaTimers(hass).includes(DE));
  const rows = TimerEntityService.listTimers(DE, hass);
  check('Alexa: a localized sensor parses as Alexa', rows.length === 1 && rows[0].isAlexaTimer, JSON.stringify(rows));
  check('Alexa: the device name comes from the registry', rows[0].deviceName === 'Küche', rows[0].deviceName);
  check('Alexa: the single-timer path uses it too',
    TimerEntityService.getTimerData(DE, hass).alexaDevice === 'Küche');
  hass.devices.echo1.name_by_user = 'Küchen-Echo';
  check('Alexa: a name the user gave the device wins', TimerEntityService.listTimers(DE, hass)[0].deviceName === 'Küchen-Echo');
}

{
  // A paused timer leaves sorted_active and lives on in sorted_all.
  const now = Date.now();
  const active = [alexaTimer('a1', 'Pasta', 'ON', 300000, now + 300000, 600000)];
  const all = [
    ...active,
    alexaTimer('a2', 'Tea', 'PAUSED', 120000, now + 120000, 180000),
  ];
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: alexaEntity(active, all) }));

  check('Alexa: paused timers are lifted out of sorted_all', timers.length === 2, `got ${timers.length}`);
  const tea = timers.find((t) => t.userDefinedLabel === 'Tea');
  check('Alexa: paused timer reports paused', tea && tea.isPaused && !tea.isActive);
  check('Alexa: paused timer trusts its remainingTime snapshot', tea && tea.remaining === 120, tea && `${tea.remaining}s`);
  check('Alexa: paused timer has no finish time', tea && tea.finishesAt === null);
}

{
  // Issue #46's shape: sorted_all is a history and keeps dead timers at OFF.
  // Those must not become rows.
  const now = Date.now();
  const active = [alexaTimer('a1', 'Pasta', 'ON', 300000, now + 300000, 600000)];
  const all = [
    ...active,
    alexaTimer('old1', 'Yesterday cake', 'OFF', 0, now - 86400000, 3600000),
    alexaTimer('old2', 'Cancelled', 'OFF', 0, 0, 60000),
  ];
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: alexaEntity(active, all) }));

  check('Alexa: OFF history entries are not listed', timers.length === 1, `got ${timers.length}`);
  check('Alexa: the surviving row is the live one', timers[0].userDefinedLabel === 'Pasta');
}

{
  // Alexa keeps a finished timer in sorted_active until it is dismissed.
  const now = Date.now();
  const entity = alexaEntity([
    alexaTimer('a1', 'Eggs', 'ON', 0, now - 5000, 300000),
    alexaTimer('a2', 'Rice', 'ON', 120000, now + 120000, 300000),
  ]);
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: entity }));
  const eggs = timers.find((t) => t.userDefinedLabel === 'Eggs');

  check('Alexa: a timer past its trigger reads as finished', eggs && eggs.finished && !eggs.isActive);
  check('Alexa: a finished timer shows full progress', eggs && eggs.progress === 100, eggs && `${eggs.progress}%`);
  check('Alexa: finishing one timer does not disturb the other',
    timers.find((t) => t.userDefinedLabel === 'Rice').isActive);
}

{
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: alexaEntity([], []) }));
  check('Alexa: a device with no timers produces no rows', timers.length === 0, `got ${timers.length}`);
}

// ── Google Home ─────────────────────────────────────────────────────────────

{
  const nowSec = Date.now() / 1000;
  const entity = googleEntity([
    { timer_id: 'g1', label: 'Laundry', status: 'set', duration: 1800, fire_time: nowSec + 900 },
    { timer_id: 'g2', label: 'Oven', status: 'set', duration: 600, fire_time: nowSec + 120 },
  ]);
  const timers = TimerEntityService.listTimers(GOOGLE, hassWith({ [GOOGLE]: entity }));

  check('Google: two set timers produce two rows', timers.length === 2, `got ${timers.length}`);
  const oven = timers.find((t) => t.userDefinedLabel === 'Oven');
  check('Google: remaining counts down to fire_time', Math.abs(oven.remaining - 120) <= 1, `${oven.remaining}s`);
  check('Google: progress uses the timer duration', Math.round(oven.progress) === 80, `${oven.progress}%`);
  check('Google: rows carry their identity', oven.timerId === 'g2' && oven.entityId === GOOGLE);
  check('Google: device name drops the sensor suffix', oven.deviceName === 'Bedroom speaker', oven.deviceName);
}

{
  const nowSec = Date.now() / 1000;
  const entity = googleEntity([
    { timer_id: 'g1', label: 'Tea', status: 'ringing', duration: 300, fire_time: nowSec - 10 },
    { timer_id: 'g2', label: 'Pizza', status: 'set', duration: 900, fire_time: nowSec + 300 },
    { timer_id: 'g3', label: 'Gone', status: 'none', duration: 60, fire_time: nowSec - 9999 },
  ]);
  const timers = TimerEntityService.listTimers(GOOGLE, hassWith({ [GOOGLE]: entity }));

  check('Google: non-displayable statuses are skipped', timers.length === 2, `got ${timers.length}`);
  const tea = timers.find((t) => t.userDefinedLabel === 'Tea');
  check('Google: a ringing timer reads as finished', tea && tea.finished && tea.googleTimerStatus === 'ringing');
  check('Google: a ringing timer shows full progress', tea && tea.progress === 100);
}

{
  // The payload carries no remaining time for a paused timer, so the parser has
  // to remember what it last saw while the timer was running.
  const nowSec = Date.now() / 1000;
  const running = googleEntity([
    { timer_id: 'g9', label: 'Rice', status: 'set', duration: 600, fire_time: nowSec + 240 },
  ]);
  TimerEntityService.listTimers(GOOGLE, hassWith({ [GOOGLE]: running }));

  const paused = googleEntity([
    { timer_id: 'g9', label: 'Rice', status: 'paused', duration: 600, fire_time: nowSec + 240 },
  ]);
  const timers = TimerEntityService.listTimers(GOOGLE, hassWith({ [GOOGLE]: paused }));

  check('Google: pausing keeps the remaining time last seen',
    timers.length === 1 && Math.abs(timers[0].remaining - 240) <= 1,
    timers.length === 1 ? `${timers[0].remaining}s` : `${timers.length} rows`);
  check('Google: paused timer reports paused', timers[0].isPaused && !timers[0].isActive);
}

{
  // Without a prior sighting there is nothing to remember, so the full duration
  // is the bounded fallback. Mirrors the single-timer path after an HA restart.
  const unseen = googleEntity([
    { timer_id: 'never-seen', label: 'Stew', status: 'paused', duration: 480, fire_time: 0 },
  ]);
  const timers = TimerEntityService.listTimers('sensor.study_timers', hassWith({ 'sensor.study_timers': unseen }));
  check('Google: an unseen paused timer falls back to its duration',
    timers.length === 1 && timers[0].remaining === 480,
    timers.length === 1 ? `${timers[0].remaining}s` : `${timers.length} rows`);
}

// ── Standard HA timers ──────────────────────────────────────────────────────

{
  const entity = {
    state: 'active',
    attributes: {
      friendly_name: 'Sprinkler',
      duration: '00:10:00',
      finishes_at: new Date(Date.now() + 300000).toISOString(),
    },
  };
  const timers = TimerEntityService.listTimers('timer.sprinkler', hassWith({ 'timer.sprinkler': entity }));
  check('Standard: a running timer.* entity yields one row', timers.length === 1, `got ${timers.length}`);
  check('Standard: the row is labelled from the entity', timers[0].userDefinedLabel === 'Sprinkler');
  check('Standard: remaining comes from finishes_at', Math.abs(timers[0].remaining - 300) <= 1, `${timers[0].remaining}s`);

  const idle = { state: 'idle', attributes: { friendly_name: 'Sprinkler', duration: '00:10:00' } };
  const none = TimerEntityService.listTimers('timer.sprinkler', hassWith({ 'timer.sprinkler': idle }));
  check('Standard: an idle timer.* entity yields no rows', none.length === 0, `got ${none.length}`);
}

// ── Voice Satellite ─────────────────────────────────────────────────────────

{
  const nowSec = Date.now() / 1000;
  const entity = voiceEntity([
    voiceTimer('v1', 'pizza timer', 300, nowSec - 190),
    voiceTimer('v2', '', 600, nowSec - 60),
  ]);
  const timers = TimerEntityService.listTimers(VOICE, hassWith({ [VOICE]: entity }));

  check('Voice: both active_timers produce rows', timers.length === 2, `got ${timers.length}`);
  const pizza = timers.find((t) => t.userDefinedLabel === 'pizza timer');
  check('Voice: remaining counts from started_at', Math.abs(pizza.remaining - 110) <= 1, `${pizza.remaining}s`);
  check('Voice: progress uses the timer duration', Math.round(pizza.progress) === 63, `${pizza.progress}%`);
  check('Voice: rows carry their identity', pizza.timerId === 'v1' && pizza.entityId === VOICE);
  check('Voice: device name comes from the satellite', pizza.deviceName === 'Portal mini', pizza.deviceName);
  check('Voice: an unnamed timer keeps no label',
    timers.find((t) => t.timerId === 'v2').userDefinedLabel === undefined);
}

{
  // Pausing rewrites total_seconds to what was left and flips is_active off, so
  // the ring must measure the originally spoken duration, not the remainder,
  // and the remaining time must freeze instead of counting on past the pause.
  const nowSec = Date.now() / 1000;
  const entity = voiceEntity([voiceTimer('v1', 'pizza timer', 111, nowSec - 600, 300, false)]);
  const timers = TimerEntityService.listTimers(VOICE, hassWith({ [VOICE]: entity }));

  check('Voice: a paused timer keeps the spoken duration for its ring',
    timers[0].duration === 300, `${timers[0].duration}s`);
  check('Voice: a paused timer freezes at total_seconds, ignoring started_at',
    timers[0].remaining === 111, `${timers[0].remaining}s`);
  check('Voice: a paused timer reports itself paused, not running',
    timers[0].isPaused === true && timers[0].isActive === false);
  check('Voice: a paused timer has no finish time', timers[0].finishesAt === null);

  // An integration older than 2026.9.8 omits is_active entirely.
  const legacy = voiceEntity([{ id: 'v1', name: 'pizza timer', total_seconds: 300, started_at: nowSec - 190 }]);
  const legacyTimers = TimerEntityService.listTimers(VOICE, hassWith({ [VOICE]: legacy }));
  check('Voice: a timer with no is_active flag still counts down',
    legacyTimers[0].isActive === true && Math.abs(legacyTimers[0].remaining - 110) <= 1,
    `${legacyTimers[0].remaining}s`);

  // Single-timer cards follow a running timer even when a paused one is nearer.
  const mixed = voiceEntity([
    voiceTimer('paused', 'soup', 30, nowSec - 600, 300, false),
    voiceTimer('running', 'pizza', 300, nowSec - 190),
  ]);
  const picked = TimerEntityService.getTimerData(VOICE, hassWith({ [VOICE]: mixed }));
  check('Voice: the single-timer view prefers a running timer over a nearer paused one',
    picked.timerId === 'running', picked.timerId);
}

{
  const watched = [];
  const found = TimerEntityService.discoverVoiceSatelliteTimers(
    hassWith({ [VOICE]: voiceEntity([]) }), (id) => watched.push(id));
  check('Voice: an idle satellite yields no rows but is watched',
    found.length === 0 && watched.includes(VOICE), `found ${found.length}, watched ${watched.length}`);

  const busy = voiceEntity([voiceTimer('v1', 'pizza timer', 300, Date.now() / 1000)]);
  check('Voice: a satellite holding a timer is discovered',
    TimerEntityService.discoverVoiceSatelliteTimers(hassWith({ [VOICE]: busy })).length === 1);

  check('Voice: a non-satellite entity is never discovered',
    TimerEntityService.discoverVoiceSatelliteTimers(
      hassWith({ 'light.kitchen': { state: 'on', attributes: {} } })).length === 0);
}

// ── Timer lists (timer_list.*, voice satellites on HA 2026.12+) ─────────────

{
  // Message shapes as a Voice PE's list sends them over timer_list/item/subscribe.
  const LIST = 'timer_list.kitchen_speaker_timers';
  const subscriptions = [];
  const connection = {
    subscribeMessage(callback, message) {
      subscriptions.push({ callback, message });
      return Promise.resolve(() => {});
    },
  };
  const hass = {
    states: { [LIST]: { state: '0', attributes: { friendly_name: 'Kitchen Speaker Timers' } } },
    entities: { [LIST]: { device_id: 'dev1' } },
    devices: { dev1: { name: 'Kitchen Speaker' } },
    connection,
  };
  const iso = (offsetSec) => new Date(Date.now() + offsetSec * 1000).toISOString();
  const listTimer = (id, name, status, extra) => ({
    timer_id: id, name, status, created_duration: 300, total_duration: 300,
    created_at: iso(-60), finishes_at: null, paused_remaining: null, ended_at: null, remaining: 0, ...extra,
  });

  const watched = [];
  const idle = TimerEntityService.discoverVoiceSatelliteTimers(hass, (id) => watched.push(id));
  check('Timer list: an idle list yields no rows but is watched and subscribed',
    idle.length === 0 && watched.includes(LIST) && subscriptions.length === 1
      && subscriptions[0].message.type === 'timer_list/item/subscribe'
      && subscriptions[0].message.entity_id === LIST);

  TimerEntityService.discoverVoiceSatelliteTimers(hass);
  check('Timer list: one subscription per list, not one per pass', subscriptions.length === 1);

  const send = subscriptions[0].callback;
  send({ type: 'timers', timers: [
    listTimer('t1', 'pizza', 'active', { finishes_at: iso(120) }),
    listTimer('t2', null, 'paused', { paused_remaining: 45.4 }),
    listTimer('t3', 'old', 'finished', { ended_at: iso(-30) }),
    listTimer('t4', 'gone', 'cancelled', { ended_at: iso(-30) }),
  ] });

  let timers = TimerEntityService.listTimers(LIST, hass);
  const pizza = timers.find((t) => t.timerId === 't1');
  const paused = timers.find((t) => t.timerId === 't2');
  check('Timer list: only running and paused timers become rows', timers.length === 2, `got ${timers.length}`);
  check('Timer list: remaining counts from finishes_at', pizza && Math.abs(pizza.remaining - 120) <= 1, `${pizza?.remaining}s`);
  check('Timer list: progress uses total_duration', pizza && Math.round(pizza.progress) === 60, `${pizza?.progress}%`);
  check('Timer list: rows are voice rows named after the device',
    pizza && pizza.isVoiceSatelliteTimer && pizza.deviceName === 'Kitchen Speaker' && pizza.userDefinedLabel === 'pizza');
  check('Timer list: a paused timer freezes at paused_remaining',
    paused && paused.isPaused && !paused.isActive && paused.remaining === 46 && paused.finishesAt === null);
  check('Timer list: an unnamed timer keeps no label', paused && paused.userDefinedLabel === undefined);
  check('Timer list: a list holding a timer is discovered',
    TimerEntityService.discoverVoiceSatelliteTimers(hass).includes(LIST));

  // Adding time changes neither the entity state nor its count: only the
  // change message tells the card.
  send({ type: 'change', event_type: 'time_changed', delta: 60,
    timer: listTimer('t1', 'pizza', 'active', { finishes_at: iso(180), total_duration: 360 }) });
  timers = TimerEntityService.listTimers(LIST, hass);
  check('Timer list: added time moves the finish',
    Math.abs(timers.find((t) => t.timerId === 't1').remaining - 180) <= 1);

  send({ type: 'change', event_type: 'cancelled',
    timer: listTimer('t2', null, 'cancelled', { ended_at: iso(0) }) });
  send({ type: 'change', event_type: 'removed', timer: listTimer('t1', 'pizza', 'active') });
  check('Timer list: cancelled and removed timers leave the rows',
    TimerEntityService.listTimers(LIST, hass).length === 0);

  check('Timer list: the single-timer view reads a list too',
    TimerEntityService.isTimerEntity(LIST) && TimerEntityService.getTimerData(LIST, hass) === null);

  hass.states = { [LIST]: { state: 'unavailable', attributes: {} } };
  TimerEntityService.listTimers(LIST, hass);
  hass.states = { [LIST]: { state: '0', attributes: {} } };
  TimerEntityService.listTimers(LIST, hass);
  check('Timer list: a list back from unavailable subscribes afresh', subscriptions.length === 2);
}

// ── Home Assistant timer helpers ────────────────────────────────────────────

{
  const helper = (state, attrs) => ({ state, attributes: { friendly_name: 'Tea', icon: 'mdi:tea', editable: true, ...attrs } });
  const running = helper('active', {
    duration: '0:05:00', last_transition: 'started', remaining: '0:05:00',
    finishes_at: new Date(Date.now() + 282000).toISOString(),
  });
  const paused = helper('paused', { duration: '0:05:00', last_transition: 'paused', remaining: '0:04:42' });
  const idle = helper('idle', { duration: '0:05:00', last_transition: 'cancelled' });

  const watched = [];
  const found = TimerEntityService.discoverStandardTimers(
    hassWith({ 'timer.tea': idle, 'light.kitchen': { state: 'on', attributes: {} } }),
    (id) => watched.push(id));
  check('Helper: an idle helper yields no rows but is watched',
    found.length === 0 && watched.length === 1 && watched[0] === 'timer.tea',
    `found ${found.length}, watched ${watched.join(', ')}`);

  check('Helper: a running helper is discovered',
    TimerEntityService.discoverStandardTimers(hassWith({ 'timer.tea': running })).length === 1);
  check('Helper: a paused helper is discovered too',
    TimerEntityService.discoverStandardTimers(hassWith({ 'timer.tea': paused })).length === 1);
  check('Helper: a non-timer entity is never discovered',
    TimerEntityService.discoverStandardTimers(
      hassWith({ 'light.kitchen': { state: 'on', attributes: {} } })).length === 0);

  // Paused helpers carry no finishes_at (core clears it on pause), so the row
  // must read the frozen `remaining` instead of counting toward a stale end.
  const service = new CountdownService({}, {});
  service.beginPass();
  const rows = service.listAllTimers({ auto_discover_timers: true },
    hassWith({ 'timer.tea': paused }));
  check('Helper: a paused helper row freezes at its remaining time',
    rows.length === 1 && rows[0].remaining === 282 && rows[0].isPaused === true,
    `${rows.length} row(s), remaining ${rows[0] && rows[0].remaining}`);
  check('Helper: the row is titled by the helper it came from',
    rows[0] && rows[0].userDefinedLabel === 'Tea' && rows[0].entityId === 'timer.tea');

  service.beginPass();
  check('Helper: discovery off means no rows',
    service.listAllTimers({}, hassWith({ 'timer.tea': running })).length === 0);

  // timer_entities narrows discovery; blank discovers everything.
  const two = hassWith({ 'timer.tea': running, 'timer.pasta': helper('active', {
    duration: '0:10:00', last_transition: 'started',
    finishes_at: new Date(Date.now() + 500000).toISOString(),
  }) });
  service.beginPass();
  check('Helper: no picker means every helper',
    service.listAllTimers({ auto_discover_timers: true }, two).length === 2);
  service.beginPass();
  const picked = service.listAllTimers(
    { auto_discover_timers: true, timer_entities: ['timer.pasta'] }, two);
  check('Helper: the picker narrows discovery to the chosen helpers',
    picked.length === 1 && picked[0].entityId === 'timer.pasta',
    picked.map((t) => t.entityId).join(', '));
  service.beginPass();
  check('Helper: an empty picker still discovers everything',
    service.listAllTimers({ auto_discover_timers: true, timer_entities: [] }, two).length === 2);
}

// ── Aggregation across devices ──────────────────────────────────────────────

{
  const now = Date.now();
  const nowSec = now / 1000;
  const states = {
    [ALEXA]: alexaEntity([
      alexaTimer('a1', 'Pasta', 'ON', 300000, now + 300000, 600000),
      alexaTimer('a2', 'Eggs', 'ON', 0, now - 1000, 300000),
    ]),
    [GOOGLE]: googleEntity([
      { timer_id: 'g1', label: 'Laundry', status: 'set', duration: 1800, fire_time: nowSec + 60 },
      { timer_id: 'g2', label: 'Nap', status: 'paused', duration: 1200, fire_time: nowSec + 1200 },
    ]),
  };

  const service = new CountdownService({}, {});
  service.beginPass();
  const timers = service.listAllTimers(
    { auto_discover_alexa: true, auto_discover_google: true },
    hassWith(states)
  );

  check('Aggregate: timers from both integrations appear together', timers.length === 4, `got ${timers.length}`);
  check('Aggregate: finished timers sort to the top', timers[0].userDefinedLabel === 'Eggs', timers[0].userDefinedLabel);
  check('Aggregate: running timers follow, soonest first',
    timers[1].userDefinedLabel === 'Laundry' && timers[2].userDefinedLabel === 'Pasta',
    timers.map((t) => t.userDefinedLabel).join(' → '));
  check('Aggregate: paused timers sort last', timers[3].userDefinedLabel === 'Nap', timers[3].userDefinedLabel);
  check('Aggregate: both devices land in the watch set',
    service.getWatchedEntities().includes(ALEXA) && service.getWatchedEntities().includes(GOOGLE),
    service.getWatchedEntities().join(', '));

  service.beginPass();
  const capped = service.listAllTimers(
    { auto_discover_alexa: true, auto_discover_google: true, max_timers: 2 },
    hassWith(states)
  );
  check('Aggregate: max_timers truncates the list', capped.length === 2, `got ${capped.length}`);
  check('Aggregate: truncation keeps the most urgent rows',
    capped[0].userDefinedLabel === 'Eggs' && capped[1].userDefinedLabel === 'Laundry');

  service.beginPass();
  const explicit = service.listAllTimers({ timer_entity: GOOGLE }, hassWith(states));
  check('Aggregate: an explicit timer_entity skips discovery',
    explicit.length === 2 && explicit.every((t) => t.entityId === GOOGLE),
    `got ${explicit.length}`);
}

{
  check('Cap: defaults to five rows', CountdownService.resolveMaxTimers({}) === 5);
  check('Cap: clamps below one', CountdownService.resolveMaxTimers({ max_timers: 0 }) === 1);
  check('Cap: clamps above twenty', CountdownService.resolveMaxTimers({ max_timers: 99 }) === 20);
  check('Cap: ignores nonsense', CountdownService.resolveMaxTimers({ max_timers: 'lots' }) === 5);
}

// ── Row naming ──────────────────────────────────────────────────────────────

{
  const now = Date.now();
  const entity = alexaEntity([
    alexaTimer('a1', 'Pizza', 'ON', 60000, now + 60000, 600000),
    alexaTimer('a2', undefined, 'ON', 90000, now + 90000, 600000),
  ]);
  const timers = TimerEntityService.listTimers(ALEXA, hassWith({ [ALEXA]: entity }));

  const named = timers.find((t) => t.userDefinedLabel === 'Pizza');
  check('Naming: a named timer carries its label', !!named);

  // The card titles a row from userDefinedLabel when there is one, and falls
  // back to the integration name otherwise - so the unnamed one must be
  // distinguishable by that field being empty.
  const unnamed = timers.find((t) => t.timerId === 'a2');
  check('Naming: an unnamed timer has no label to use',
    !!unnamed && !unnamed.userDefinedLabel, unnamed && String(unnamed.userDefinedLabel));

  // The device is what the title falls back to before the brand, so it has to
  // survive the parse either way.
  check('Naming: both rows still know their device',
    named.deviceName === 'Kitchen' && unnamed.deviceName === 'Kitchen');
}

// ── A pinned entry that follows a timer entity ──────────────────────────────

{
  // An entry may name a timer_entity instead of a date. CountdownService
  // already prefers a timer over a target_date, so the row builder only has to
  // give it the right identity - the timer's chip, and its paused state.
  const nowSec = Date.now() / 1000;
  const states = {
    [GOOGLE]: googleEntity([
      { timer_id: 'g1', label: 'Laundry', status: 'paused', duration: 900, fire_time: nowSec + 300 },
    ]),
  };

  const rows = TimerEntityService.listTimers(GOOGLE, hassWith(states));
  check('Entry timers: the entity resolves through the same parser', rows.length === 1);
  check('Entry timers: a paused entity reports paused', rows[0].isPaused === true);

  // The card decides the row kind from the entity id, so those predicates are
  // what a pinned entry's chip depends on.
  check('Entry timers: a Google entity is recognised', TimerEntityService.isGoogleTimer(GOOGLE));
  check('Entry timers: an Alexa entity is recognised', TimerEntityService.isAlexaTimer(ALEXA));
  check('Entry timers: a standard timer is neither',
    !TimerEntityService.isAlexaTimer('timer.sprinkler') && !TimerEntityService.isGoogleTimer('timer.sprinkler'));
}

// show_name_in_countdown: false (#61). No localize is passed, so the subtitle
// comes back as its translation key, which is what these compare.
{
  const tea = { isAlexaTimer: true, isActive: true, isPaused: false, remaining: 272, duration: 300,
    progress: 10, finishesAt: null, userDefinedLabel: 'Tea', alexaDevice: 'Kitchen' };
  const sub = (data, showName) => TimerEntityService.getTimerSubtitle(data, true, undefined, true, showName);

  check('Name toggle: the default still names the timer', sub(tea) === 'timer.remaining_with_label');
  check('Name toggle: off leaves the time alone', sub(tea, false) === 'timer.remaining');
  check('Name toggle: off drops the device from an unnamed timer',
    sub({ ...tea, userDefinedLabel: undefined }, false) === 'timer.remaining');
  check('Name toggle: off, paused',
    sub({ ...tea, isActive: false, isPaused: true }, false) === 'timer.paused_without_label');
  check('Name toggle: off, finished', sub({ ...tea, finished: true }, false) === 'timer.complete');
  check('Name toggle: off, an idle device keeps its usual text',
    sub({ ...tea, isActive: false, remaining: 0, progress: 0 }, false) === 'timer.no_timers_device');
  check('Name toggle: off, a Google timer',
    sub({ isGoogleTimer: true, isActive: true, isPaused: false, remaining: 60, duration: 60, progress: 0,
      finishesAt: null, userDefinedLabel: 'Eggs' }, false) === 'timer.remaining');
}

// ── Eventy rows: the one big number ─────────────────────────────────────────

{
  const zero = { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 };
  const pick = (parts, config = {}) => primaryDisplayUnit({ ...zero, ...parts }, config);
  const timer = pick({ minutes: 4, seconds: 32, total: 272000 });
  check('Big number: a 4m 32s timer reads 4 minutes', timer.value === 4 && timer.unit === 'minute', JSON.stringify(timer));
  const event = pick({ months: 2, days: 3, total: 1 });
  check('Big number: the largest unit wins', event.value === 2 && event.unit === 'month', JSON.stringify(event));
  const noMonths = pick({ months: 2, days: 3, total: 1 }, { show_months: false });
  check('Big number: a hidden unit is skipped', noMonths.value === 3 && noMonths.unit === 'day', JSON.stringify(noMonths));
  const done = pick({});
  check('Big number: nothing left reads 0 seconds', done.value === 0 && done.unit === 'second', JSON.stringify(done));
}

// ── countdown_style (issue #66) ─────────────────────────────────────────────

{
  check('Countdown style: no setting keeps the ring', listyRowLook(undefined, true) === 'ring');
  check('Countdown style: default is the ring', listyRowLook('default', true) === 'ring');
  check('Countdown style: pill on a row with a time', listyRowLook('pill', true) === 'pill');
  check('Countdown style: pill on a pinned date keeps the ring', listyRowLook('pill', false) === 'ring');
  check('Countdown style: eventy on any row', listyRowLook('eventy', true) === 'eventy' && listyRowLook('eventy', false) === 'eventy');
  check('Countdown style: an unknown value falls back to the ring', listyRowLook('gridy', true) === 'ring');
}

// ── Summary ─────────────────────────────────────────────────────────────────

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  console.log('Failures:');
  failed.forEach((r) => console.log(`  - ${r.name}`));
  process.exit(1);
}
