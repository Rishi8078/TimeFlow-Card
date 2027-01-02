/**
 * Update-loop harness.
 *
 * Drives the built card against a virtual clock and a synthetic hass so the
 * scheduling behaviour can be asserted directly: how often the card recomputes,
 * how often it repaints, and whether it stops when it should.
 *
 * Everything here talks to the real bundle. The only fakes are the clock, the
 * DOM, and Home Assistant itself.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BUNDLE = path.join(__dirname, '..', 'timeflow-card.js');
const CARD_TAG = 'timeflow-card';

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------- virtual clock
function createClock(startMs) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  const clock = {
    now: () => now,
    timerCount: () => timers.size,
    setInterval(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms: Math.max(1, ms | 0), next: now + Math.max(1, ms | 0), repeat: true });
      return id;
    },
    setTimeout(fn, ms) {
      const id = nextId++;
      const d = Math.max(0, ms | 0);
      timers.set(id, { fn, ms: d, next: now + d, repeat: false });
      return id;
    },
    clear(id) { timers.delete(id); },
    /** Advance virtual time, firing due timers and flushing microtasks between each. */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let dueId, due;
        for (const [id, t] of timers) {
          if (t.next <= end && (!due || t.next < due.next)) { dueId = id; due = t; }
        }
        if (!due) break;
        now = due.next;
        if (due.repeat) due.next = now + due.ms;
        else timers.delete(dueId);
        due.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
  return clock;
}

// ---------------------------------------------------------------- synthetic hass
function createHass({ entities = 0, alexa = false, alexaActive = true } = {}) {
  const states = {};
  for (let i = 0; i < entities; i++) {
    states[`sensor.filler_${i}`] = { state: '1', attributes: { friendly_name: `F${i}` } };
  }
  if (alexa) {
    const future = Date.now() + 600000;
    states['sensor.echo_dot_next_timer'] = {
      state: 'unknown',
      attributes: {
        friendly_name: 'Echo Dot next timer',
        total_active: alexaActive ? 1 : 0,
        total_all: 5,
        sorted_active: alexaActive
          ? [{ id: 'f', timerLabel: 'Pasta', status: 'ON', remainingTime: 584000, triggerTime: future }]
          : [],
        sorted_all: [
          { id: 'a', timerLabel: 'Pasta', status: 'OFF', remainingTime: 0, triggerTime: 1788095387806 },
          { id: 'b', timerLabel: 'Laundry', status: 'OFF', remainingTime: 0, triggerTime: 1788095998708 },
        ],
      },
    };
  }

  const subscriptions = [];
  return {
    states,
    language: 'en',
    locale: { language: 'en' },
    user: { name: 'Test' },
    connection: {
      subscribeMessage(onMessage, params) {
        const subscription = { onMessage, params, active: true };
        subscriptions.push(subscription);
        return Promise.resolve(() => { subscription.active = false; });
      },
    },
    /** Simulate HA pushing a rendered template result. */
    pushTemplate(template, result, listeners = { all: false, domains: [], entities: [], time: false }) {
      const sub = subscriptions.find((s) => s.active && s.params && s.params.template === template);
      if (!sub) return false;
      sub.onMessage({ result, listeners });
      return true;
    },
    subscriptionCount: () => subscriptions.filter((s) => s.active).length,
    subscribedTemplates: () => subscriptions.filter((s) => s.active).map((s) => s.params && s.params.template),
  };
}

/**
 * Home Assistant replaces the state object of whatever changed and hands the
 * card a new hass. Everything untouched keeps its old object identity, which is
 * exactly what the guard relies on.
 */
function nextHass(hass, entityId, nextState) {
  const clone = Object.create(Object.getPrototypeOf(hass));
  Object.assign(clone, hass);
  clone.states = { ...hass.states };
  if (entityId) {
    clone.states[entityId] = { ...(hass.states[entityId] || {}), ...nextState };
  }
  return clone;
}

// ---------------------------------------------------------------- bundle sandbox
function loadBundle(clock) {
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(clock.now());
      else super(...args);
    }
    static now() { return clock.now(); }
  }

  class MockHTMLElement {
    constructor() { this.shadowRoot = null; this._attrs = {}; this.isConnected = true; }
    attachShadow() {
      this.shadowRoot = { innerHTML: '', appendChild() {}, querySelector: () => null, querySelectorAll: () => [] };
      return this.shadowRoot;
    }
    setAttribute(k, v) { this._attrs[k] = v; }
    getAttribute(k) { return this._attrs[k] ?? null; }
    removeAttribute(k) { delete this._attrs[k]; }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true; }
    connectedCallback() {}
    disconnectedCallback() {}
  }

  class LitElementMock extends MockHTMLElement {
    constructor() {
      super();
      this.renderRoot = this.attachShadow({ mode: 'open' });
      this.updateComplete = Promise.resolve(true);
      this.__renderCount = 0;
      this.__requestUpdateCount = 0;
    }
    static properties = {};
    static styles = '';
    render() { return { strings: [''], values: [] }; }
    updated() {}
    firstUpdated() {}
    requestUpdate() { this.__requestUpdateCount++; return Promise.resolve(true); }
    addController() {}
    removeController() {}
  }

  const decorator = (extra) => () => (target, key) => {
    if (!target.constructor.properties) target.constructor.properties = {};
    target.constructor.properties[key] = extra;
  };

  const context = {
    console,
    Date: FakeDate,
    Math, JSON, Object, Array, String, Number, Boolean, Error, Promise, Symbol, Map, Set, RegExp,
    parseInt, parseFloat, isNaN, isFinite,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clear(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms),
    clearInterval: (id) => clock.clear(id),
    HTMLElement: MockHTMLElement,
    LitElement: LitElementMock,
    html: (strings, ...values) => ({ strings, values, type: 'html' }),
    css: (strings, ...values) => ({ strings, values, type: 'css' }),
    svg: (strings, ...values) => ({ strings, values, type: 'svg' }),
    nothing: null,
    property: decorator({}),
    state: decorator({ state: true }),
    customElements: {
      _defs: {},
      define(name, ctor) { this._defs[name] = ctor; },
      get(name) { return this._defs[name]; },
    },
    performance: { now: () => clock.now() },
    requestAnimationFrame: (cb) => clock.setTimeout(cb, 16),
    cancelAnimationFrame: (id) => clock.clear(id),
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    NodeFilter: { SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_COMMENT: 128 },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8 },
  };
  context.window = context;
  context.globalThis = context;
  context.window.customCards = [];
  context.document = {
    createElement: () => new MockHTMLElement(),
    createTextNode: (t) => ({ nodeType: 3, textContent: t }),
    createComment: (t) => ({ nodeType: 8, textContent: t }),
    createTreeWalker: () => ({ nextNode: () => null, currentNode: null }),
    addEventListener() {},
    removeEventListener() {},
    hidden: false,
    visibilityState: 'visible',
  };

  // The bundle is an ES module. Strip the import/export statements so it can run
  // as a plain script inside the vm; the globals it needs are on `context`.
  let source = fs.readFileSync(BUNDLE, 'utf8');
  source = source.replace(/^\s*import\s+[^;]*?;/gm, '');
  source = source.replace(/export\s*\{[^}]*\};?\s*$/m, '');

  vm.createContext(context);
  vm.runInContext(source, context);
  return context;
}

// ---------------------------------------------------------------- card driver
async function mountCard(config, hassOpts = {}) {
  const clock = createClock(Date.UTC(2026, 7, 31, 12, 0, 0));
  const context = loadBundle(clock);
  const Card = context.customElements.get(CARD_TAG);
  if (!Card) throw new Error(`${CARD_TAG} was not registered by the bundle`);

  const hass = createHass(hassOpts);
  const card = new Card();

  const counters = { recomputes: 0, renders: 0 };
  const originalRecompute = card._updateCountdownAndRender.bind(card);
  card._updateCountdownAndRender = async (...args) => {
    counters.recomputes++;
    return originalRecompute(...args);
  };

  // The bundle carries its own copy of Lit, so the reactive machinery here is
  // real. Only the final lit-html commit needs a live DOM, so replace `update`
  // with a version that still builds the template (catching render bugs) but
  // does not write it anywhere. `updated()` is invoked by performUpdate after
  // this returns, so the card's own lifecycle is untouched.
  const originalRender = card.render.bind(card);
  // Walk past LitElement.prototype.update (which does the lit-html commit) to
  // ReactiveElement.prototype.update, which is the half that clears
  // isUpdatePending. Skipping it leaves the element permanently pending and no
  // further update is ever scheduled.
  let proto = Object.getPrototypeOf(card);
  while (proto && !Object.prototype.hasOwnProperty.call(proto, 'update')) {
    proto = Object.getPrototypeOf(proto);
  }
  const reactiveUpdate = proto && Object.getPrototypeOf(proto).update;
  if (typeof reactiveUpdate !== 'function') {
    throw new Error('could not locate ReactiveElement.prototype.update');
  }
  card.update = function update(changedProperties) {
    counters.renders++;
    originalRender();
    reactiveUpdate.call(this, changedProperties);
  };

  // Mount in the order Home Assistant uses: setConfig and hass are assigned
  // before the element is attached. setConfig calls clearTemplateCache(), which
  // disconnects the template service, so connecting first would leave the card
  // with no template subscriptions.
  card.setConfig(config);
  card.hass = hass;
  card.connectedCallback();
  await card.updateComplete;
  await flush();
  await flush();

  return { card, hass, clock, counters, context };
}

// ---------------------------------------------------------------- assertions
const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const YEAR_CONFIG = {
  type: 'custom:timeflow-card',
  title: 'Year',
  target_date: '2027-01-01T00:00:00',
  creation_date: '2026-01-01T00:00:00',
};

// The case the whole exercise is about: a card whose smallest visible unit is a
// day, so nothing it displays can change more than once every 24 hours.
const DAYS_ONLY_CONFIG = {
  ...YEAR_CONFIG,
  show_days: true,
  show_hours: false,
  show_minutes: false,
  show_seconds: false,
};

// ---------------------------------------------------------------- tests
async function testIntervalLifecycle() {
  const { card, clock } = await mountCard({ ...YEAR_CONFIG });
  const afterMount = clock.timerCount();
  check('interval starts when the card mounts', afterMount >= 1, `${afterMount} timer(s)`);

  card.disconnectedCallback();
  await flush();
  const afterDisconnect = clock.timerCount();
  check('interval is cleared on disconnect', afterDisconnect === 0, `${afterDisconnect} timer(s)`);

  card.connectedCallback();
  await flush();
  check('interval restarts on reconnect', clock.timerCount() >= 1, `${clock.timerCount()} timer(s)`);
  card.disconnectedCallback();
}

async function testWakeRate() {
  const { clock, counters } = await mountCard({
    ...YEAR_CONFIG, show_days: false, show_hours: true, show_minutes: true, show_seconds: true,
  });
  counters.recomputes = 0;
  counters.renders = 0;
  await clock.advance(60_000);
  check('a seconds-showing card wakes 60x per minute', counters.recomputes === 60,
    `${counters.recomputes} recomputes, ${counters.renders} renders`);
  return counters;
}

async function testTemplatePush() {
  const mount = await mountCard({
    ...YEAR_CONFIG,
    title: "{{ states('sensor.event_name') }}",
  });
  const { card, hass, counters } = mount;

  await mount.clock.advance(1000);
  const templates = hass.subscribedTemplates();
  const subscribed = templates.includes("{{ states('sensor.event_name') }}");
  check('title template is subscribed', subscribed, `${hass.subscriptionCount()} subscription(s)`);
  if (!subscribed) return;

  const before = counters.recomputes;
  hass.pushTemplate("{{ states('sensor.event_name') }}", 'Birthday');
  await flush();
  await flush();

  const recomputed = counters.recomputes > before;
  check('a template push triggers a recompute', recomputed,
    `${counters.recomputes - before} recompute(s) after push`);
  check('a template push reaches the rendered title', card._resolvedConfig.title === 'Birthday',
    `title is ${JSON.stringify(card._resolvedConfig.title)}`);
}

async function testTimerLookedUpOncePerPass() {
  const mount = await mountCard(
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 200, alexa: true }
  );
  const service = mount.card.countdownService;

  let discoveries = 0;
  const originalFind = service._findBestSmartTimer.bind(service);
  service._findBestSmartTimer = (...args) => { discoveries++; return originalFind(...args); };

  mount.counters.recomputes = 0;
  await mount.clock.advance(10_000);

  const perPass = discoveries / mount.counters.recomputes;
  check('the timer source is resolved once per pass', perPass === 1,
    `${discoveries} lookups over ${mount.counters.recomputes} passes (${perPass.toFixed(2)}/pass)`);
  mount.card.disconnectedCallback();
}

async function testIrrelevantHassChangeIsIgnored() {
  const mount = await mountCard({ ...YEAR_CONFIG }, { entities: 50 });
  mount.counters.recomputes = 0;
  mount.counters.renders = 0;

  mount.card.hass = nextHass(mount.hass, 'sensor.filler_7', { state: '99' });
  await mount.card.updateComplete;
  await flush();

  check('an unrelated state change causes no recompute',
    mount.counters.recomputes === 0 && mount.counters.renders === 0,
    `${mount.counters.recomputes} recomputes, ${mount.counters.renders} renders`);
  mount.card.disconnectedCallback();
}

async function testWatchedEntityChangeWakesTheCard() {
  const mount = await mountCard(
    { type: 'custom:timeflow-card', title: 'Timer', timer_entity: 'sensor.echo_dot_next_timer' },
    { entities: 50, alexa: true }
  );
  mount.counters.recomputes = 0;

  mount.card.hass = nextHass(mount.hass, 'sensor.echo_dot_next_timer', { state: 'active' });
  await mount.card.updateComplete;
  await flush();

  check('a change to the card\'s own timer entity does recompute',
    mount.counters.recomputes > 0, `${mount.counters.recomputes} recompute(s)`);
  mount.card.disconnectedCallback();
}

async function testLocaleChangeStillUpdates() {
  const mount = await mountCard({ ...YEAR_CONFIG }, { entities: 50 });
  mount.counters.renders = 0;

  const withLocale = nextHass(mount.hass, null, null);
  withLocale.locale = { language: 'de' };
  mount.card.hass = withLocale;
  await mount.card.updateComplete;
  await flush();

  check('a locale change still updates the card', mount.counters.renders > 0,
    `${mount.counters.renders} render(s)`);
  mount.card.disconnectedCallback();
}

async function testIdleDeviceStartingATimerIsInstant() {
  // The realistic case: every Echo already has a next_timer sensor, and one of
  // them gains a timer. That entity is in the watch set even while idle, so the
  // card reacts to the state change rather than waiting for a poll.
  const mount = await mountCard(
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 50, alexa: true, alexaActive: false }
  );
  mount.counters.recomputes = 0;

  const future = mount.clock.now() + 300000;
  mount.card.hass = nextHass(mount.hass, 'sensor.echo_dot_next_timer', {
    attributes: {
      friendly_name: 'Echo Dot next timer',
      total_active: 1,
      total_all: 1,
      sorted_active: [{ id: 'z', timerLabel: 'Rice', status: 'ON', remainingTime: 300000, triggerTime: future }],
      sorted_all: [{ id: 'z', timerLabel: 'Rice', status: 'ON', remainingTime: 300000, triggerTime: future }],
    },
  });
  await mount.card.updateComplete;
  await flush();
  await flush();

  const total = mount.card.countdownService.getTimeRemaining().total;
  check('an idle device starting a timer is picked up with no clock advance',
    mount.counters.recomputes > 0 && total === 300000,
    `${mount.counters.recomputes} recompute(s), total=${total}ms`);
  mount.card.disconnectedCallback();
}

async function testTemplatesSurviveAConfigChange() {
  const mount = await mountCard({
    ...YEAR_CONFIG,
    title: "{{ states('sensor.event_name') }}",
  });
  await mount.clock.advance(1000);

  // Reconfiguring a card that is already on screen must not kill its templates.
  mount.card.setConfig({
    ...YEAR_CONFIG,
    title: "{{ states('sensor.other_name') }}",
  });
  await mount.card.updateComplete;
  await mount.clock.advance(1000);

  const subscribed = mount.hass.subscribedTemplates().includes("{{ states('sensor.other_name') }}");
  mount.hass.pushTemplate("{{ states('sensor.other_name') }}", 'Renamed');
  await flush();
  await flush();

  check('templates keep working after setConfig on a mounted card',
    subscribed && mount.card._resolvedConfig.title === 'Renamed',
    `subscribed=${subscribed}, title=${JSON.stringify(mount.card._resolvedConfig.title)}`);
  mount.card.disconnectedCallback();
}

async function testNewTimerOnSecondDeviceIsFound() {
  const mount = await mountCard(
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 50, alexa: true, alexaActive: false }
  );

  // A second Echo the card has never seen starts a timer. Use the harness clock,
  // not the wall clock: the card sees virtual time and the two are hours apart.
  const future = mount.clock.now() + 300000;
  const withSecondDevice = nextHass(mount.hass, null, null);
  withSecondDevice.states['sensor.kitchen_echo_next_timer'] = {
    state: 'unknown',
    attributes: {
      friendly_name: 'Kitchen Echo next timer',
      total_active: 1,
      total_all: 1,
      sorted_active: [{ id: 'k', timerLabel: 'Bread', status: 'ON', remainingTime: 300000, triggerTime: future }],
      sorted_all: [{ id: 'k', timerLabel: 'Bread', status: 'ON', remainingTime: 300000, triggerTime: future }],
    },
  };
  mount.card.hass = withSecondDevice;
  await mount.card.updateComplete;

  // A brand new entity is the one case the guard cannot cover: no pass has ever
  // read it, so nothing is watching it. The idle wake finds it instead.
  await mount.clock.advance(60_000);

  const total = mount.card.countdownService.getTimeRemaining().total;
  check('a timer on an entity that did not exist is found by the idle wake',
    total > 0 && total <= 300000,
    `remaining total=${total}ms`);
  mount.card.disconnectedCallback();
}

async function testDaysOnlyCardDoesNotRepaint() {
  const mount = await mountCard({ ...DAYS_ONLY_CONFIG }, { entities: 50 });

  // Let the backoff reach its ceiling first, then measure the steady state.
  await mount.clock.advance(120_000);
  mount.counters.renders = 0;
  mount.counters.recomputes = 0;
  await mount.clock.advance(120_000);

  check('a days-only card idles to about one wake a minute and never repaints',
    mount.counters.recomputes <= 3 && mount.counters.renders === 0,
    `${mount.counters.recomputes} wakes, ${mount.counters.renders} renders in 2 minutes`);
  mount.card.disconnectedCallback();
}

async function testExpiryIsNotMissedByBackoff() {
  // Minutes only, so the display is static for most of the timer's life and the
  // backoff climbs. The wake must still land on the expiry instant.
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    title: 'Soon',
    creation_date: '2026-08-31T11:00:00.000Z',
    target_date: '2026-08-31T12:01:30.000Z',   // 90s after the harness clock starts
    show_days: false,
    show_hours: false,
    show_minutes: true,
    show_seconds: false,
  }, { entities: 50 });

  await mount.clock.advance(89_000);
  const beforeExpiry = mount.card._expired;

  // One more second takes it past the target.
  await mount.clock.advance(1_500);

  check('a card that has idled still notices expiry on time',
    beforeExpiry === false && mount.card._expired === true,
    `expired before=${beforeExpiry}, after=${mount.card._expired}`);
  mount.card.disconnectedCallback();
}

async function testLongCountdownDoesNotSpin() {
  // Five years is 73x the maximum setTimeout delay. An uncapped schedule would
  // fire immediately and loop.
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    title: 'Far',
    creation_date: '2026-01-01T00:00:00.000Z',
    target_date: '2031-08-31T12:00:00.000Z',
    show_days: true,
    show_hours: false,
    show_minutes: false,
    show_seconds: false,
  }, { entities: 50 });

  await mount.clock.advance(120_000);
  mount.counters.recomputes = 0;
  await mount.clock.advance(600_000);

  check('a five-year countdown does not spin', mount.counters.recomputes <= 12,
    `${mount.counters.recomputes} wakes in 10 minutes`);
  mount.card.disconnectedCallback();
}

async function testStoppedCardRestartsOnConfigChange() {
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    title: 'Done',
    creation_date: '2020-01-01T00:00:00.000Z',
    target_date: '2020-01-02T00:00:00.000Z',
  }, { entities: 50 });

  await mount.clock.advance(5_000);
  const stopped = mount.clock.timerCount() === 0;

  mount.card.setConfig({
    type: 'custom:timeflow-card',
    title: 'Live again',
    creation_date: '2026-08-31T00:00:00.000Z',
    target_date: '2027-01-01T00:00:00.000Z',
  });
  await mount.card.updateComplete;
  await flush();

  check('an expired card stops waking, and a new config restarts it',
    stopped && mount.clock.timerCount() >= 1,
    `stopped=${stopped}, timers after reconfigure=${mount.clock.timerCount()}`);
  mount.card.disconnectedCallback();
}

async function testSecondsCardStillRepaints() {
  const mount = await mountCard(
    { ...YEAR_CONFIG, show_days: false, show_hours: true, show_minutes: true, show_seconds: true },
    { entities: 50 }
  );
  mount.counters.renders = 0;
  await mount.clock.advance(10_000);

  check('a seconds card still repaints every tick', mount.counters.renders === 10,
    `${mount.counters.renders} renders in 10s`);
  mount.card.disconnectedCallback();
}

async function testCountUpKeepsTicking() {
  const { clock, counters } = await mountCard({
    type: 'custom:timeflow-card',
    title: 'Since',
    mode: 'count_up',
    creation_date: '2020-01-01T00:00:00',
    target_date: '2020-01-01T00:00:00',
  });
  counters.recomputes = 0;
  await clock.advance(10_000);
  check('a count_up card keeps waking past its start date', counters.recomputes > 0,
    `${counters.recomputes} recomputes in 10s`);
}

async function baseline(label, config, hassOpts) {
  const { clock, counters, card } = await mountCard(config, hassOpts);
  counters.recomputes = 0;
  counters.renders = 0;

  const started = process.hrtime.bigint();
  await clock.advance(60_000);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

  const perWake = counters.recomputes ? elapsedMs / counters.recomputes : 0;
  console.log(
    `  ${label.padEnd(34)} ${String(counters.recomputes).padStart(3)} wakes  ` +
    `${String(counters.renders).padStart(3)} renders  ${perWake.toFixed(3)} ms/wake`
  );
  card.disconnectedCallback();
  return { wakes: counters.recomputes, renders: counters.renders, perWake };
}

/**
 * What the guard is actually for: Home Assistant hands every card a new hass on
 * every state change anywhere in the system. This measures how many of those a
 * card reacts to.
 */
async function churn(label, config, hassOpts, { changesPerSecond = 20, seconds = 10, guard = true } = {}) {
  const mount = await mountCard(config, hassOpts);
  if (!guard) {
    // Restores the pre-Phase-2 behaviour: react to every hass assignment.
    mount.card.shouldUpdate = () => true;
  }
  mount.counters.recomputes = 0;
  mount.counters.renders = 0;

  const gap = Math.floor(1000 / changesPerSecond);
  let hass = mount.hass;
  const total = changesPerSecond * seconds;
  for (let i = 0; i < total; i++) {
    hass = nextHass(hass, `sensor.filler_${i % 50}`, { state: String(i) });
    mount.card.hass = hass;
    await mount.card.updateComplete;
    await mount.clock.advance(gap);
  }

  const ticks = seconds;
  console.log(
    `  ${label.padEnd(34)} ${String(total).padStart(4)} unrelated changes + ${ticks} ticks ` +
    `-> ${String(mount.counters.recomputes).padStart(4)} recomputes, ` +
    `${String(mount.counters.renders).padStart(4)} renders`
  );
  mount.card.disconnectedCallback();
}

// Passes share CountdownService instances and await mid-way, so two running at
// once corrupt each other. Fire three back-to-back and watch the pass body.
async function testPassesDoNotOverlap() {
  const { card } = await mountCard(YEAR_CONFIG);
  let inFlight = 0;
  let maxInFlight = 0;
  let runs = 0;
  const runPass = card._runPass.bind(card);
  card._runPass = async () => {
    inFlight++;
    runs++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await flush();
      return await runPass();
    } finally {
      inFlight--;
    }
  };

  await Promise.all([
    card._updateCountdownAndRender(),
    card._updateCountdownAndRender(),
    card._updateCountdownAndRender(),
  ]);

  check('Passes: overlapping calls never run two passes at once', maxInFlight === 1, `max ${maxInFlight}`);
  check('Passes: calls made during a pass collapse into one re-run', runs === 2, `${runs} runs`);
}

// A listy card whose only rows are pinned: before the wake plan knew about
// them there was no deadline at all, so a pinned timer could finish up to the
// 60s backoff cap late.
async function testPinnedRowsSetTheWakeDeadline() {
  // No other source on purpose: the validator used to reject pinned-only listy.
  const LISTY = { type: 'custom:timeflow-card', style: 'listy', title: 'Pinned' };

  const counting = await mountCard({
    ...LISTY,
    countdowns: [{ title: 'Soon', target_date: '2026-09-02T00:00:00' }],
  });
  const plan = counting.card._buildWakePlan();
  const remaining = counting.card._entryCountdown.getTimeRemaining().total;
  check('Pinned: a counting row sets the wake deadline',
    plan.deadlineMs !== null && Math.abs(plan.deadlineMs - remaining) < 1000,
    `deadline ${plan.deadlineMs}, remaining ${remaining}`);

  const up = await mountCard({
    ...LISTY,
    countdowns: [{ title: 'Since', target_date: '2026-01-01T00:00:00', mode: 'count_up' }],
  });
  check('Pinned: a count-up row sets no deadline',
    up.card._buildWakePlan().deadlineMs === null);

  // A freshly added entry has an empty target_date; it used to inherit the
  // expired row above it through the shared entry service.
  const added = await mountCard({
    ...LISTY,
    countdowns: [
      { title: 'Done', target_date: '2026-01-01T00:00:00' },
      { title: 'New', target_date: '' },
    ],
  });
  const [done, fresh] = added.card._listRows;
  check('Pinned: a blank row does not inherit the row above',
    done.state === 'finished' && fresh.state !== 'finished' && fresh.subtitle !== done.subtitle,
    `above ${done.state} "${done.subtitle}", blank ${fresh.state} "${fresh.subtitle}"`);

  const many = await mountCard({
    ...LISTY,
    max_timers: 1,
    countdowns: ['A', 'B', 'C'].map((title) => ({ title, target_date: '2026-09-02T00:00:00' })),
  });
  check('Pinned: card size counts every pinned row past max_timers',
    many.card.getCardSize() === 4, `size ${many.card.getCardSize()}`);
}

async function testEventRowsStayActiveUntilTheirEnd() {
  const originalTimezone = process.env.TZ;
  process.env.TZ = 'Europe/Madrid';
  try {
    const listy = { type: 'custom:timeflow-card', style: 'listy', title: 'Events' };
    const manualDateOnly = await mountCard({
      ...listy,
      countdowns: [{ title: 'Manual date', target_date: '2026-08-31' }],
    });
    check('Events: manual date-only countdowns keep their original midnight expiry',
      manualDateOnly.card._listRows[0].state === 'finished',
      JSON.stringify(manualDateOnly.card._listRows[0]));
    manualDateOnly.card.disconnectedCallback();

    const timed = await mountCard({
      ...listy,
      countdowns: [{
        title: 'Timed event',
        target_date: '2026-08-31T13:00:00Z',
        creation_date: '2026-08-31T12:00:00Z',
        expired_text: 'Event ended',
      }],
    });
    check('Events: a started event counts down to its finish timestamp',
      timed.card._listRows[0].state === 'running');
    await timed.clock.advance(61 * 60 * 1000);
    check('Events: an event enters its finished state at the finish timestamp',
      timed.card._listRows[0].state === 'finished' && timed.card._listRows[0].subtitle === 'Event ended');
    timed.card.disconnectedCallback();

  } finally {
    if (originalTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = originalTimezone;
  }
}

// A listy card whose rows hold still must not repaint: the rows array is rebuilt
// every pass, and it used to be reactive state, so each rebuild repainted.
async function testStillListyCardDoesNotRepaint() {
  const mount = await mountCard({
    type: 'custom:timeflow-card', style: 'listy', title: 'Pinned',
    countdowns: [{ title: 'Done', target_date: '2026-01-01T00:00:00' }],
  });
  await mount.clock.advance(120_000);
  mount.counters.renders = 0;
  mount.counters.recomputes = 0;
  await mount.clock.advance(120_000);
  check('a listy card with still rows never repaints',
    mount.counters.recomputes > 0 && mount.counters.renders === 0,
    `${mount.counters.recomputes} wakes, ${mount.counters.renders} renders in 2 minutes`);
  mount.card.disconnectedCallback();
}

async function testDynamicCountdownTemplateUpdates() {
  const template = "{{ states('sensor.birthdays') }}";
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: 'Birthdays',
    countdowns: [{ title: 'Manual', target_date: '2026-09-02T00:00:00' }],
    countdowns_template: template,
  });
  const { card, hass, counters } = mount;
  await mount.clock.advance(1000);

  check('Dynamic countdowns: Home Assistant template is subscribed',
    hass.subscribedTemplates().includes(template));
  const listeners = { all: false, domains: [], entities: ['sensor.birthdays'], time: false };
  const firstOutput = '[{"title":"First Birthday","target_date":"2026-09-03T00:00:00"}]';
  hass.pushTemplate(template, firstOutput, listeners);
  await flush();
  await flush();

  check('Dynamic countdowns: generated rows append after manual rows',
    card._resolvedConfig.countdowns.map((entry) => entry.title).join(',') === 'Manual,First Birthday');
  check('Dynamic countdowns: generated row reaches the list renderer',
    card._listRows.map((row) => row.title).join(',') === 'Manual,First Birthday');
  check('Dynamic countdowns: template entity dependencies are watched',
    card._watchedEntities.includes('sensor.birthdays'));

  const stableEntries = card._resolvedConfig.countdowns;
  const stableRenders = counters.renders;
  hass.pushTemplate(template, firstOutput, listeners);
  await flush();
  await flush();
  check('Dynamic countdowns: unchanged output keeps the resolved array and avoids repaint',
    card._resolvedConfig.countdowns === stableEntries && counters.renders === stableRenders);

  hass.pushTemplate(template, '[{"title":"Updated Birthday","target_date":"2026-09-04T00:00:00"}]', listeners);
  await flush();
  await flush();
  check('Dynamic countdowns: a new template result updates the list',
    card._listRows.map((row) => row.title).join(',') === 'Manual,Updated Birthday');

  // Home Assistant parses JSON-looking template output into a native array.
  hass.pushTemplate(template, [{ title: 'Native Birthday', target_date: '2026-09-05T00:00:00' }], listeners);
  await flush();
  await flush();
  check('Dynamic countdowns: a native array template result is rendered',
    card._listRows.map((row) => row.title).join(',') === 'Manual,Native Birthday');
  card.disconnectedCallback();
}

async function testDynamicEntryTemplateSubscriptionsAreReconciled() {
  const template = "{{ states('sensor.birthdays') }}";
  const cardTemplate = "{{ states('sensor.card_title') }}";
  const manualTemplate = "{{ states('sensor.manual_title') }}";
  const removedTemplate = "{{ states('sensor.removed') }}";
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: cardTemplate,
    countdowns: [{ title: manualTemplate, target_date: '2099-06-12' }],
    countdowns_template: template,
  });
  const { card, hass } = mount;
  await mount.clock.advance(1000);

  hass.states['sensor.old_date'] = { state: '2099-06-12', attributes: {} };
  hass.pushTemplate(template, `[{"title":"${removedTemplate}","target_date":"sensor.old_date"}]`);
  await flush();
  await flush();
  check('Dynamic countdowns: generated row templates are subscribed',
    hass.subscribedTemplates().includes(removedTemplate));
  check('Dynamic countdowns: generated direct entity dependencies are watched',
    card._watchedEntities.includes('sensor.old_date'));

  hass.pushTemplate(template, '[{"title":"Generated","target_date":"2099-06-12"}]');
  await flush();
  await flush();
  const activeTemplates = hass.subscribedTemplates();
  check('Dynamic countdowns: removed generated row templates are unsubscribed',
    !activeTemplates.includes(removedTemplate));
  check('Dynamic countdowns: removed generated direct entity dependencies are no longer watched',
    !card._watchedEntities.includes('sensor.old_date'), card._watchedEntities.join(', '));
  check('Dynamic countdowns: card-level, manual-row, and source templates stay subscribed',
    activeTemplates.includes(cardTemplate)
      && activeTemplates.includes(manualTemplate)
      && activeTemplates.includes(template));
  card.disconnectedCallback();
}

async function testDynamicCountdownStaleResultIsDiscarded() {
  const oldTemplate = "{{ states('sensor.old_birthdays') }}";
  const newTemplate = "{{ states('sensor.new_birthdays') }}";
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: 'Birthdays',
    countdowns_template: oldTemplate,
  });
  const { card } = mount;
  let releaseOldTemplate;
  let delayOldTemplate = true;
  card.templateService.evaluateTemplate = async (template) => {
    if (template === oldTemplate && delayOldTemplate) {
      delayOldTemplate = false;
      await new Promise((resolve) => { releaseOldTemplate = resolve; });
      return '[{"title":"Stale","target_date":"2026-09-03T00:00:00"}]';
    }
    if (template === newTemplate) {
      return '[{"title":"Current","target_date":"2026-09-04T00:00:00"}]';
    }
    return '';
  };

  const stalePass = card._updateCountdownAndRender();
  await flush();
  card.setConfig({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: 'Birthdays',
    countdowns_template: newTemplate,
  });
  releaseOldTemplate();
  await stalePass;

  check('Dynamic countdowns: a stale result cannot replace newer configuration',
    card._resolvedConfig.countdowns.map((entry) => entry.title).join(',') === 'Current');
  card.disconnectedCallback();
}

async function testNoTemplatePreservesCountdownConfig() {
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: 'Timers',
    auto_discover_timers: true,
  });
  check('Dynamic countdowns: configurations without the option retain their shape',
    !Object.prototype.hasOwnProperty.call(mount.card._resolvedConfig, 'countdowns'));
  mount.card.disconnectedCallback();
}

// The pinned-countdowns editor keeps per-entry panel state by index. Removing an
// entry above one open in YAML used to leave YAML mode on the old index, so the
// next entry down opened onto the removed one's stale YAML box.
async function testYamlModeFollowsItsEntry() {
  const context = loadBundle(createClock(Date.UTC(2026, 7, 31, 12, 0, 0)));
  context.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  const Editor = context.customElements.get('ha-form-tf_countdowns');
  const editor = new Editor();
  editor.data = [{ title: 'A' }, { title: 'B' }, { title: 'C' }];

  editor._toggleYaml(1);
  const structure = editor._structure;
  editor._remove(0);

  check('Editor: YAML mode follows its entry when one above is removed',
    editor._yamlMode[0] === true && !editor._yamlMode[1] && editor._structure > structure,
    `yamlMode ${JSON.stringify(editor._yamlMode)}, structure ${structure} -> ${editor._structure}`);
}

// The listy editor has no card-level entity field, but the card still followed a
// leftover timer_entity and ignored discovery; switching style used to keep it
// hidden in the config.
async function testListyStyleCarriesTimerEntityOver() {
  const context = loadBundle(createClock(Date.UTC(2026, 7, 31, 12, 0, 0)));
  context.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  const Editor = context.customElements.get('timeflow-card-editor');
  const editor = new Editor();
  editor._config = { type: 'custom:timeflow-card', timer_entity: 'timer.pasta', auto_discover_alexa: true };

  editor._setStyle('listy');

  const cfg = editor._config;
  check('Editor: switching to listy moves timer_entity into a pinned row',
    !cfg.timer_entity && cfg.countdowns?.length === 1 && cfg.countdowns[0].timer_entity === 'timer.pasta',
    JSON.stringify(cfg));
}

// show_name_in_countdown defaults to on, and the form echoes every field it
// shows on any change, so "on" must not be written into the user's YAML.
async function testNameSwitchOnlyStoresOff() {
  const context = loadBundle(createClock(Date.UTC(2026, 7, 31, 12, 0, 0)));
  context.CustomEvent = class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } };
  const Editor = context.customElements.get('timeflow-card-editor');
  const editor = new Editor();
  editor._config = { type: 'custom:timeflow-card', timer_entity: 'sensor.kitchen_next_timer' };

  editor._formChanged({ detail: { value: { show_name_in_countdown: true } } });
  check('Editor: the name switch left on writes nothing', !('show_name_in_countdown' in editor._config),
    JSON.stringify(editor._config));

  editor._formChanged({ detail: { value: { show_name_in_countdown: false } } });
  check('Editor: the name switch turned off is stored', editor._config.show_name_in_countdown === false);

  editor._formChanged({ detail: { value: { show_name_in_countdown: true } } });
  check('Editor: turning it back on removes the key', !('show_name_in_countdown' in editor._config));
}

// Discovered rows take their colours from the brand palette; text colour was the
// one the styling section never offered.
async function testBrandTextColourReachesTheRow() {
  const mount = await mountCard({
    type: 'custom:timeflow-card', style: 'listy', title: 'Timers',
    auto_discover_alexa: true, alexa_text: '#ff0000',
  }, { alexa: true });

  const rows = mount.card._listRows;
  check('Listy: alexa_text colours the discovered row',
    rows.length > 0 && rows[0].textColor === '#ff0000',
    `${rows.length} row(s), textColor ${rows[0] && rows[0].textColor}`);
  mount.card.disconnectedCallback();

  // alexa_pill paints the row behind that text. Unset it stays undefined, so
  // the card background shows through exactly as it did before the option.
  const painted = await mountCard({
    type: 'custom:timeflow-card', style: 'listy', title: 'Timers',
    auto_discover_alexa: true, alexa_pill: '#101820',
  }, { alexa: true });
  const paintedRows = painted.card._listRows;
  check('Listy: alexa_pill fills the discovered row',
    paintedRows.length > 0 && paintedRows[0].background === '#101820',
    `background ${paintedRows[0] && paintedRows[0].background}`);
  painted.card.disconnectedCallback();

  const bare = await mountCard({
    type: 'custom:timeflow-card', style: 'listy', title: 'Timers',
    auto_discover_alexa: true,
  }, { alexa: true });
  check('Listy: no pill colour leaves the row transparent',
    bare.card._listRows[0] && bare.card._listRows[0].background === undefined,
    `background ${bare.card._listRows[0] && bare.card._listRows[0].background}`);
  bare.card.disconnectedCallback();
}

async function testDelayedTemplateSubscriptionPassesAreSerialized() {
  const sourceTemplate = "{{ states('sensor.birthdays') }}";
  const rowTemplate = "{{ states('sensor.row_title') }}";
  const mount = await mountCard({
    type: 'custom:timeflow-card',
    style: 'listy',
    title: 'Birthdays',
    countdowns_template: sourceTemplate,
  });
  const { card, hass } = mount;
  const subscribeMessage = hass.connection.subscribeMessage.bind(hass.connection);
  let releaseSubscription;
  hass.connection.subscribeMessage = (onMessage, params) => {
    const subscription = subscribeMessage(onMessage, params);
    if (params.template !== rowTemplate) return subscription;
    return new Promise((resolve) => {
      releaseSubscription = () => resolve(subscription);
    });
  };

  hass.pushTemplate(sourceTemplate, [{ title: rowTemplate, target_date: '2099-06-12' }]);
  for (let attempt = 0; attempt < 10 && !releaseSubscription; attempt++) await flush();
  const subscriptionWasDelayed = typeof releaseSubscription === 'function';
  if (subscriptionWasDelayed) {
    hass.pushTemplate(sourceTemplate, []);
    releaseSubscription();
    for (let attempt = 0; attempt < 10; attempt++) await flush();
  }

  const activeTemplates = hass.subscribedTemplates();
  check('Dynamic countdowns: a delayed row subscription does not overlap update passes',
    subscriptionWasDelayed && !activeTemplates.includes(rowTemplate)
      && activeTemplates.includes(sourceTemplate),
    activeTemplates.join(', '));
  card.disconnectedCallback();
}

async function testEmptyExpiredTimerText() {
  const timer = 'timer.boost';
  const { card, hass } = await mountCard({
    type: 'custom:timeflow-card', timer_entity: timer, expired_text: '',
  });
  const attributes = { duration: '00:10:00', remaining: '00:05:00' };
  card.hass = nextHass(hass, timer, { state: 'active', attributes });
  await flush();
  card.hass = nextHass(card.hass, timer, { state: 'idle', attributes });
  await flush();
  const output = card.render();
  const slot = output.strings.findIndex((part) => part.includes('class="subtitle"'));
  check('An explicitly empty expired_text suppresses the timer-ready subtitle',
    slot >= 0 && output.values[slot] === '', JSON.stringify(output.values[slot]));
  card.disconnectedCallback();
}

// ---------------------------------------------------------------- main
(async () => {
  console.log('\nUpdate-loop harness\n' + '='.repeat(62));

  await testIntervalLifecycle();
  await testWakeRate();
  await testTemplatePush();
  await testTimerLookedUpOncePerPass();
  await testIrrelevantHassChangeIsIgnored();
  await testWatchedEntityChangeWakesTheCard();
  await testLocaleChangeStillUpdates();
  await testIdleDeviceStartingATimerIsInstant();
  await testNewTimerOnSecondDeviceIsFound();
  await testTemplatesSurviveAConfigChange();
  await testDaysOnlyCardDoesNotRepaint();
  await testStillListyCardDoesNotRepaint();
  await testDynamicCountdownTemplateUpdates();
  await testDynamicEntryTemplateSubscriptionsAreReconciled();
  await testDelayedTemplateSubscriptionPassesAreSerialized();
  await testDynamicCountdownStaleResultIsDiscarded();
  await testNoTemplatePreservesCountdownConfig();
  await testYamlModeFollowsItsEntry();
  await testListyStyleCarriesTimerEntityOver();
  await testNameSwitchOnlyStoresOff();
  await testBrandTextColourReachesTheRow();
  await testExpiryIsNotMissedByBackoff();
  await testLongCountdownDoesNotSpin();
  await testStoppedCardRestartsOnConfigChange();
  await testSecondsCardStillRepaints();
  await testCountUpKeepsTicking();
  await testPassesDoNotOverlap();
  await testPinnedRowsSetTheWakeDeadline();
  await testEventRowsStayActiveUntilTheirEnd();
  await testEmptyExpiredTimerText();

  console.log('\nBaseline (60s of virtual time, one card)\n' + '-'.repeat(62));
  await baseline('days-only target_date', { ...DAYS_ONLY_CONFIG }, { entities: 1500 });
  await baseline('default flags (auto unit)', { ...YEAR_CONFIG }, { entities: 1500 });
  await baseline('seconds target_date',
    { ...YEAR_CONFIG, show_days: false, show_hours: true, show_minutes: true, show_seconds: true },
    { entities: 1500 });
  await baseline('auto-discovery, 1500 entities',
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 1500, alexa: true });
  await baseline('auto-discovery, 3000 entities',
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 3000, alexa: true });

  console.log('\nUnrelated hass churn (20 changes/s for 10s)\n' + '-'.repeat(62));
  await churn('plain target_date', { ...YEAR_CONFIG }, { entities: 200 });
  await churn('with a title template',
    { ...YEAR_CONFIG, title: "{{ states('sensor.filler_0') }}" }, { entities: 200 });
  await churn('auto-discovery',
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 200, alexa: true });
  await churn('plain target_date, guard OFF', { ...YEAR_CONFIG }, { entities: 200 }, { guard: false });
  await churn('auto-discovery, guard OFF',
    { type: 'custom:timeflow-card', title: 'Timer', auto_discover_alexa: true },
    { entities: 200, alexa: true }, { guard: false });

  const failed = results.filter((r) => !r.pass);
  console.log('\n' + '='.repeat(62));
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error('Harness error:', err);
  process.exit(1);
});
