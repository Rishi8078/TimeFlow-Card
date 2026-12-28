import { TemplateService, looksLikeEntityId } from './TemplateService';
import { HomeAssistant, CountdownState, CardConfig, ListRow } from '../types/index';
import { TimerEntityService, TimerData } from './Timer';
import { LocalizeFunction } from '../utils/localize';
import { 
  MS_PER_SECOND, 
  MS_PER_MINUTE, 
  MS_PER_HOUR, 
  MS_PER_DAY,
  MS_PER_WEEK,
  SECONDS_PER_MINUTE,
  SECONDS_PER_HOUR,
  parseMillisecondsToUnits,
  parseDurationInputToMilliseconds,
  parseSecondsToUnits,
  getUnitLabel
} from '../utils/TimeUtils';

/** A countdown broken into units, as CountdownService.timeRemaining holds it. */
export type TimeBreakdown = Pick<CountdownState, 'years' | 'months' | 'weeks' | 'days' | 'hours' | 'minutes' | 'seconds' | 'total'>;

export type PrimaryUnit = 'year' | 'month' | 'week' | 'day' | 'hour' | 'minute' | 'second';

/** How a listy row is drawn: the ring (default), the time pill, or the eventy body. */
export type ListyLook = 'ring' | 'pill' | 'eventy';

/**
 * The look countdown_style asks for. The pill needs a time to show, so a row
 * without one (a pinned date) keeps the ring; anything unknown is the default.
 */
export function listyRowLook(style: CardConfig['countdown_style'], hasTime: boolean): ListyLook {
  if (style === 'eventy') return 'eventy';
  return style === 'pill' && hasTime ? 'pill' : 'ring';
}

/**
 * Is a listy card idle, for hide_when_inactive? Yes when it has no rows, or
 * only pinned dates that have passed. A finished timer still counts: it is
 * ringing and someone needs to see it.
 */
export function listyIsIdle(rows: Pick<ListRow, 'kind' | 'state'>[]): boolean {
  return rows.every((row) => row.kind === 'event' && row.state === 'finished');
}

/**
 * The one unit a countdown is best told in - "12 days", "4 minutes" - as the
 * eventy style shows it. The largest non-zero unit the config shows wins.
 */
export function primaryDisplayUnit(breakdown: TimeBreakdown, config: CardConfig): { value: number; unit: PrimaryUnit } {
  const { years, months, weeks, days, hours, minutes, seconds, total } = breakdown;
  const { show_years, show_months, show_weeks, show_days, show_hours, show_minutes, show_seconds } = config;

  if (show_years !== false && years > 0) {
    return { value: years, unit: 'year' };
  }
  if (show_months !== false && months > 0) {
    return { value: months, unit: 'month' };
  }
  if (show_weeks !== false && weeks > 0) {
    return { value: weeks, unit: 'week' };
  }
  if (show_days !== false && days > 0) {
    return { value: days, unit: 'day' };
  }
  if (show_hours !== false && hours > 0) {
    return { value: hours, unit: 'hour' };
  }
  if (show_minutes !== false && minutes > 0) {
    return { value: minutes, unit: 'minute' };
  }
  if (show_seconds !== false && seconds > 0) {
    return { value: seconds, unit: 'second' };
  }

  const totalMs = total || 0;

  if (totalMs <= 0) {
    return { value: 0, unit: show_seconds !== false ? 'second' : 'day' };
  }

  const fallback = parseMillisecondsToUnits(totalMs);

  if (fallback.days > 0) {
    return { value: fallback.days, unit: 'day' };
  }
  if (fallback.hours > 0) {
    return { value: fallback.hours, unit: 'hour' };
  }
  if (fallback.minutes > 0) {
    return { value: fallback.minutes, unit: 'minute' };
  }
  if (fallback.seconds > 0) {
    return { value: fallback.seconds, unit: 'second' };
  }

  return { value: 0, unit: 'second' };
}

/** Rows the 'listy' style draws when max_timers is not set. */
const DEFAULT_MAX_TIMERS = 5;

/**
 * CountdownService - Enhanced with Alexa Timer support
 * Handles countdown calculations and time unit management
 * Provides clean separation of countdown logic from presentation
 */
export class CountdownService {
  private templateService: any;
  private dateParser: any;
  private timeRemaining: CountdownState;
  // Span of the whole countdown/count-up window in ms, captured by
  // calculateProgress(). 0 when there is no bounded window (e.g. an open-ended
  // count-up). Used by the gridy style to size its dot grid to the timeframe.
  private _totalDurationMs: number = 0;

  // Entity ids the last pass consulted, for the card's shouldUpdate guard.
  private _watchedEntities: Set<string> = new Set();

  // Timer lookup memoised for one update pass; cleared by beginPass().
  private _passTimerSource: {
    timerData: TimerData | null;
    smartTimer: { entityId: string; timerData: TimerData } | null;
  } | null = null;
  private expired: boolean;
  // Cache last selected smart timer (for autodiscovery finished display - Alexa or Google)
  private lastAlexaTimerData: any | null;

  constructor(templateService: any, dateParser: any) {
    this.templateService = templateService;
    this.dateParser = dateParser;
    this.timeRemaining = { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 };
    this.expired = false;
    this.lastAlexaTimerData = null;
  }

  private _getMode(config: CardConfig): 'count_down' | 'count_up' {
    return config.mode === 'count_up' ? 'count_up' : 'count_down';
  }

  private _buildZeroState(): CountdownState {
    return { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 };
  }

  private _calculateRangeState(
    startTimestamp: number,
    endTimestamp: number,
    config: CardConfig,
    roundUpHiddenUnits: boolean
  ): CountdownState {
    if (endTimestamp <= startTimestamp) {
      return this._buildZeroState();
    }

    const { show_years, show_months, show_weeks, show_days, show_hours, show_minutes, show_seconds } = config;
    const roundDaysOnceFromHiddenRemainder = roundUpHiddenUnits && !!show_days && !show_hours && !show_minutes && !show_seconds;

    let years = 0, months = 0, weeks = 0, days = 0, hours = 0, minutes = 0, seconds = 0;
    let totalMilliseconds = endTimestamp - startTimestamp;
    const rangeStart = new Date(startTimestamp);
    const rangeEnd = new Date(endTimestamp);

    if (show_years) {
      const yearResult = this._calculateCalendarYears(rangeStart, rangeEnd);
      years = yearResult.years;
      totalMilliseconds = yearResult.remainingMs;
      rangeStart.setFullYear(rangeStart.getFullYear() + years);
    }

    if (show_months) {
      const calendarResult = this._calculateCalendarMonths(rangeStart, rangeEnd);
      months = calendarResult.months;
      totalMilliseconds = calendarResult.remainingMs;
    } else if (show_years && !show_months) {
      const additionalYears = this._calculateCalendarYears(rangeStart, rangeEnd);
      years += additionalYears.years;
      totalMilliseconds = additionalYears.remainingMs;
      rangeStart.setFullYear(rangeStart.getFullYear() + additionalYears.years);
    }

    if (show_weeks) {
      weeks = Math.floor(totalMilliseconds / MS_PER_WEEK);
      totalMilliseconds %= MS_PER_WEEK;
    }

    if (show_days) {
      days = Math.floor(totalMilliseconds / MS_PER_DAY);
      totalMilliseconds %= MS_PER_DAY;
    } else if ((show_years || show_months || show_weeks) && !show_days) {
      const extraDays = Math.floor(totalMilliseconds / MS_PER_DAY);
      if (show_weeks) {
        weeks += Math.floor(extraDays / 7);
        totalMilliseconds -= Math.floor(extraDays / 7) * 7 * MS_PER_DAY;
      }
    }

    // When days is the smallest visible unit, round up once if any hidden remainder exists.
    // This avoids stacking the same partial day again in the hidden hour/minute/second branches.
    if (roundDaysOnceFromHiddenRemainder && totalMilliseconds > 0) {
      days += 1;
      totalMilliseconds = 0;
    }

    if (show_hours) {
      hours = Math.floor(totalMilliseconds / MS_PER_HOUR);
      totalMilliseconds %= MS_PER_HOUR;
    } else if ((show_years || show_months || show_weeks || show_days) && !show_hours) {
      const extraHours = Math.floor(totalMilliseconds / MS_PER_HOUR);
      const wholeDaysFromHours = Math.floor(extraHours / 24);
      if (show_days) {
        days += wholeDaysFromHours;
        totalMilliseconds -= wholeDaysFromHours * MS_PER_DAY;
      } else if (show_weeks) {
        days += wholeDaysFromHours;
        weeks += Math.floor(days / 7);
        days = days % 7;
        totalMilliseconds -= wholeDaysFromHours * MS_PER_DAY;
      }
    }

    if (show_minutes) {
      minutes = Math.floor(totalMilliseconds / MS_PER_MINUTE);
      totalMilliseconds %= MS_PER_MINUTE;
    } else if ((show_years || show_months || show_weeks || show_days || show_hours) && !show_minutes) {
      const extraMinutes = Math.floor(totalMilliseconds / MS_PER_MINUTE);
      if (show_hours) {
        const wholeHoursFromMinutes = Math.floor(extraMinutes / SECONDS_PER_MINUTE);
        hours += wholeHoursFromMinutes;
        totalMilliseconds -= wholeHoursFromMinutes * MS_PER_HOUR;
      } else if (show_days) {
        const wholeDaysFromMinutes = Math.floor(extraMinutes / (SECONDS_PER_MINUTE * 24));
        days += wholeDaysFromMinutes;
        totalMilliseconds -= wholeDaysFromMinutes * MS_PER_DAY;
      }
    }

    if (show_seconds) {
      seconds = Math.floor(totalMilliseconds / MS_PER_SECOND);
    } else if ((show_years || show_months || show_weeks || show_days || show_hours || show_minutes) && !show_seconds) {
      const extraSeconds = Math.floor(totalMilliseconds / MS_PER_SECOND);
      if (show_minutes) {
        minutes += Math.floor(extraSeconds / SECONDS_PER_MINUTE);
      } else if (show_hours) {
        hours += Math.floor(extraSeconds / SECONDS_PER_HOUR);
      } else if (show_days) {
        days += roundUpHiddenUnits ? Math.ceil(extraSeconds / (SECONDS_PER_HOUR * 24)) : Math.floor(extraSeconds / (SECONDS_PER_HOUR * 24));
      }
    }

    return { years, months, weeks, days, hours, minutes, seconds, total: endTimestamp - startTimestamp };
  }

  /**
   * Adds calendar months to a date. When the day does not exist in the target
   * month (31 Jan + 1 month), the last day of that month is used, not the
   * overflow into the next one (3 Mar).
   */
  private _addCalendarMonths(date: Date, monthsToAdd: number): Date {
    const result = new Date(date);
    result.setDate(1);
    result.setMonth(result.getMonth() + monthsToAdd);
    const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
    result.setDate(Math.min(date.getDate(), lastDay));
    return result;
  }

  /**
   * Calculates precise calendar months between now and target date
   * Returns the number of full calendar months and remaining milliseconds
   * @param {Date} nowDate - Current date
   * @param {Date} targetDate - Target date
   * @returns {{ months: number, remainingMs: number }} - Calendar months and remaining time
   */
  private _calculateCalendarMonths(nowDate: Date, targetDate: Date): { months: number; remainingMs: number } {
    // Handle expired case
    if (targetDate <= nowDate) {
      return { months: 0, remainingMs: 0 };
    }

    // Count full calendar months. Each step is measured from the original date,
    // so a short month (31 Jan + 1 month = 28 Feb) cannot push the day of the
    // month forward for the steps after it.
    let months = 0;

    while (this._addCalendarMonths(nowDate, months + 1) <= targetDate) {
      months++;
    }

    // Calculate remaining milliseconds after full months
    const remainingMs = targetDate.getTime() - this._addCalendarMonths(nowDate, months).getTime();

    return { months, remainingMs };
  }

  /**
   * Calculates precise calendar years between now and target date
   * Returns the number of full calendar years and remaining milliseconds
   * @param {Date} nowDate - Current date
   * @param {Date} targetDate - Target date
   * @returns {{ years: number, remainingMs: number }} - Calendar years and remaining time
   */
  private _calculateCalendarYears(nowDate: Date, targetDate: Date): { years: number; remainingMs: number } {
    if (targetDate <= nowDate) {
      return { years: 0, remainingMs: 0 };
    }

    let years = 0;
    const tempDate = new Date(nowDate);

    while (true) {
      const nextYear = new Date(tempDate);
      nextYear.setFullYear(nextYear.getFullYear() + 1);
      if (nextYear <= targetDate) {
        years++;
        tempDate.setFullYear(tempDate.getFullYear() + 1);
      } else {
        break;
      }
    }

    const remainingMs = targetDate.getTime() - tempDate.getTime();
    return { years, remainingMs };
  }

  /**
   * Discovers and selects the best smart timer based on priority:
   * active → paused → finished
   * 
   * @param config - Card configuration
   * @param hass - Home Assistant object
   * @returns Object with chosen entity ID and timer data, or null if none found
   */
  /**
   * Resolves the timer backing this card, memoised for the duration of one
   * update pass.
   *
   * updateCountdown() and calculateProgress() are called back to back and both
   * need the same answer. Without the memo each one re-parsed the Alexa
   * attributes, and for an auto-discovery card each one walked every entity in
   * hass.states - twice the work for a value that cannot have changed in
   * between. beginPass() is what makes the memo safe: nothing is reused across
   * passes, so a card still notices a timer starting or stopping.
   */
  private _resolveTimerSource(
    config: CardConfig,
    hass: HomeAssistant | null
  ): { timerData: TimerData | null; smartTimer: { entityId: string; timerData: TimerData } | null } {
    if (this._passTimerSource) {
      return this._passTimerSource;
    }

    let timerData: TimerData | null = null;
    let smartTimer: { entityId: string; timerData: TimerData } | null = null;

    if (config.timer_entity && hass) {
      this._watchedEntities.add(config.timer_entity);
      timerData = TimerEntityService.getTimerData(config.timer_entity, hass);
    }
    if (!timerData && hass) {
      smartTimer = this._findBestSmartTimer(config, hass);
    }

    this._passTimerSource = { timerData, smartTimer };
    return this._passTimerSource;
  }

  /**
   * Starts a new update pass, discarding anything memoised for the previous one.
   * Call this once per pass before updateCountdown()/calculateProgress().
   */
  beginPass(): void {
    this._passTimerSource = null;
    this._watchedEntities.clear();
  }

  /**
   * Entity ids the last pass actually consulted. Used to decide whether a hass
   * change is worth reacting to. For auto-discovery this is the set of timer
   * entities that currently hold a timer, not every candidate on the system: a
   * timer starting on a device that had none is picked up by the next tick.
   */
  getWatchedEntities(): string[] {
    return Array.from(this._watchedEntities);
  }

  /**
   * Folds an entity read elsewhere into this pass's watch set. The 'listy'
   * style evaluates its pinned entries through a second CountdownService, and
   * whatever those entries consulted still has to reach the card's
   * shouldUpdate guard.
   */
  noteWatchedEntity(entityId: string): void {
    if (entityId) {
      this._watchedEntities.add(entityId);
    }
  }

  /**
   * Every live timer this card can see, flattened across devices and ordered the
   * way a list wants to read them. Backs the 'listy' style; nothing else calls
   * it, so the single-timer path pays none of its cost.
   *
   * Two sources feed it, matching the rest of the card: an explicit
   * timer_entity if one is configured, otherwise whatever auto-discovery finds.
   * Both go through TimerEntityService.listTimers, so a device running four
   * timers contributes four rows rather than one.
   *
   * @param config - Resolved card config
   * @param hass - Home Assistant object
   * @returns TimerData[] - Sorted, capped list of timers to display
   */
  listAllTimers(config: CardConfig, hass: HomeAssistant | null): TimerData[] {
    if (!hass) return [];

    const entityIds: string[] = [];

    if (config.timer_entity) {
      entityIds.push(config.timer_entity);
    } else {
      // Every candidate is watched, including idle devices: those are exactly
      // the entities that change when someone starts a timer. Same reasoning as
      // _findBestSmartTimer.
      const watch = (entityId: string) => this._watchedEntities.add(entityId);
      if (config.auto_discover_alexa) {
        entityIds.push(...TimerEntityService.discoverAlexaTimers(hass, watch));
      }
      if (config.auto_discover_google) {
        entityIds.push(...TimerEntityService.discoverGoogleTimers(hass, watch));
      }
      if (config.auto_discover_voice_satellite) {
        entityIds.push(...TimerEntityService.discoverVoiceSatelliteTimers(hass, watch));
      }
      if (config.auto_discover_timers) {
        entityIds.push(...TimerEntityService.discoverStandardTimers(hass, watch, config.timer_entities));
      }
    }

    const timers: TimerData[] = [];
    const seen = new Set<string>();

    for (const entityId of entityIds) {
      if (seen.has(entityId)) continue;
      seen.add(entityId);
      this._watchedEntities.add(entityId);
      timers.push(...TimerEntityService.listTimers(entityId, hass));
    }

    timers.sort(CountdownService.compareTimersForDisplay);

    const max = CountdownService.resolveMaxTimers(config);
    return timers.length > max ? timers.slice(0, max) : timers;
  }

  /**
   * Row order: anything finished sits at the top because it is asking to be
   * dealt with, then running timers soonest-first, then paused ones. Ties break
   * on label so the order does not wobble between passes when two timers share a
   * remaining time.
   */
  private static compareTimersForDisplay(a: TimerData, b: TimerData): number {
    const rank = (t: TimerData): number => {
      if (t.finished) return 0;
      if (t.isActive) return 1;
      return 2;
    };

    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;

    if (a.remaining !== b.remaining) return a.remaining - b.remaining;

    const labelA = a.userDefinedLabel || a.deviceName || '';
    const labelB = b.userDefinedLabel || b.deviceName || '';
    return labelA.localeCompare(labelB);
  }

  /** How many rows the list style will draw. Defaults to 5, clamped to 1-20. */
  static resolveMaxTimers(config: CardConfig): number {
    const raw = Number(config.max_timers);
    if (!Number.isFinite(raw)) return DEFAULT_MAX_TIMERS;
    return Math.min(20, Math.max(1, Math.floor(raw)));
  }

  private _findBestSmartTimer(
    config: CardConfig,
    hass: HomeAssistant
  ): { entityId: string; timerData: TimerData } | null {
    // Skip if explicit timer_entity is configured
    if (config.timer_entity) return null;

    // Skip if auto-discovery is not enabled
    if (!TimerEntityService.hasAutoDiscovery(config)) return null;

    const smartTimers: string[] = [];

    // Every candidate goes into the watch set, including devices with no timer
    // running. Those are precisely the entities that change when someone starts
    // a timer, so watching them makes discovery event-driven rather than
    // something the card has to poll for.
    const watch = (entityId: string) => this._watchedEntities.add(entityId);

    if (config.auto_discover_alexa) {
      smartTimers.push(...TimerEntityService.discoverAlexaTimers(hass, watch));
    }
    if (config.auto_discover_google) {
      smartTimers.push(...TimerEntityService.discoverGoogleTimers(hass, watch));
    }
    if (config.auto_discover_voice_satellite) {
      smartTimers.push(...TimerEntityService.discoverVoiceSatelliteTimers(hass, watch));
    }
    if (config.auto_discover_timers) {
      smartTimers.push(...TimerEntityService.discoverStandardTimers(hass, watch, config.timer_entities));
    }

    if (smartTimers.length === 0) return null;

    // Priority selection: active → paused → finished
    const priorities: Array<(data: TimerData) => boolean> = [
      (t) => t.isActive,
      (t) => t.isPaused,
      (t) => !!t.finished,
    ];

    for (const predicate of priorities) {
      const entityId = smartTimers.find(id => {
        const data = TimerEntityService.getTimerData(id, hass);
        return data && predicate(data);
      });

      if (entityId) {
        const timerData = TimerEntityService.getTimerData(entityId, hass);
        if (timerData) {
          return { entityId, timerData };
        }
      }
    }

    return null;
  }

  /**
   * Updates the countdown based on current configuration (enhanced for Alexa)
   * @param {Object} config - Card configuration
   * @param {Object} hass - Home Assistant object
   * @returns {Promise<Object>} - Time remaining object
   */
  async updateCountdown(config: CardConfig, hass: HomeAssistant | null): Promise<CountdownState> {
    try {
      const mode = this._getMode(config);

      const { timerData, smartTimer } = this._resolveTimerSource(config, hass);

      // TIMER ENTITY SUPPORT (including Alexa timers)
      if (config.timer_entity && hass) {
        if (timerData) {
          // Convert TimerData to CountdownState
          this.timeRemaining = this._timerDataToCountdownState(timerData);
          this.expired = TimerEntityService.isTimerExpired(timerData);
          return this.timeRemaining;
        }
      }

      // AUTO-DISCOVERY: Try smart assistant timers if enabled
      if (hass) {
        if (smartTimer) {
          // Cache for later finished display when list becomes empty
          this.lastAlexaTimerData = smartTimer.timerData;
          this.timeRemaining = this._timerDataToCountdownState(smartTimer.timerData);
          this.expired = TimerEntityService.isTimerExpired(smartTimer.timerData);
          return this.timeRemaining;
        }

        // Check if auto-discovery was enabled but no timer found
        if (TimerEntityService.hasAutoDiscovery(config)) {
          // Fallback: if we have cached data and it's finished, return finished state
          if (this.lastAlexaTimerData && TimerEntityService.isTimerExpired(this.lastAlexaTimerData)) {
            this.timeRemaining = this._timerDataToCountdownState(this.lastAlexaTimerData);
            this.expired = true;
            return this.timeRemaining;
          }
          // No active or paused timers - clear state
          this.lastAlexaTimerData = null;
          this.timeRemaining = { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0, total: 0 };
          this.expired = false;
          return this.timeRemaining;
        }
      }

      if (!config.target_date) return this._clearState();

      const now = new Date().getTime();
      const targetDateValue = await this._resolveDate(config.target_date);

      if (!targetDateValue) {
        return this._clearState();
      }

      // Use the helper method for consistent date parsing
      const targetDate = this.dateParser.parseISODate(targetDateValue);

      if (isNaN(targetDate)) {
        return this._clearState();
      }

      if (mode === 'count_up') {
        this.timeRemaining = now > targetDate
          ? this._calculateRangeState(targetDate, now, config, false)
          : this._buildZeroState();
        this.expired = false;
      } else if (targetDate > now) {
        this.timeRemaining = this._calculateRangeState(now, targetDate, config, true);
        this.expired = false;
      } else {
        this.timeRemaining = this._buildZeroState();
        this.expired = true;
      }

      return this.timeRemaining;
    } catch (error) {
      return this._clearState();
    }
  }

  /**
   * An early return clears what the last countdown left behind, so the listy
   * card's shared entry service never hands one row the previous row's time.
   * Done here, not in beginPass(): a reset there is visible to a render that
   * lands mid-pass, which drew "Starting..." and, with the display signature
   * unchanged, never repainted (issue #71).
   */
  private _clearState(): CountdownState {
    this.timeRemaining = this._buildZeroState();
    this.expired = false;
    return this.timeRemaining;
  }

  /**
   * A date field's value, or undefined while it names an entity Home Assistant
   * hasn't handed the card yet. Unresolved, the entity id itself comes back,
   * and the date parser's last resort turns unreadable text into "now" - which
   * drew a countdown as finished, with a full ring, until the real date arrived.
   */
  private async _resolveDate(value: string | undefined): Promise<string | undefined> {
    if (!value) return undefined;
    const resolved = await this.templateService.resolveValue(value);
    return resolved === value && looksLikeEntityId(value) ? undefined : resolved;
  }

  /**
   * Calculates progress percentage (enhanced for Alexa and Google Home)
   * @param {Object} config - Card configuration
   * @param {Object} hass - Home Assistant object
   * @returns {Promise<number>} - Progress percentage (0-100)
   */
  async calculateProgress(config: CardConfig, hass: HomeAssistant | null): Promise<number> {
    const mode = this._getMode(config);
    this._totalDurationMs = 0;

    const { timerData, smartTimer } = this._resolveTimerSource(config, hass);

    // TIMER ENTITY SUPPORT (including Alexa and Google timers)
    if (config.timer_entity && hass) {
      if (!timerData) return 0;
      this._totalDurationMs = Math.max(0, (timerData.duration || 0) * 1000);
      return timerData.progress;
    }

    // AUTO-DISCOVERY: Try smart assistant timers if enabled
    if (hass) {
      if (smartTimer) {
        this._totalDurationMs = Math.max(0, (smartTimer.timerData.duration || 0) * 1000);
        return smartTimer.timerData.progress;
      }
    }

    const targetDateValue = await this._resolveDate(config.target_date);
    if (!targetDateValue) return 0;

    // Use the helper method for consistent date parsing
    const targetDate = this.dateParser.parseISODate(targetDateValue);
    const now = Date.now();

    if (mode === 'count_up') {
      if (isNaN(targetDate) || now <= targetDate) return 0;

      const elapsed = now - targetDate;

      if (config.count_up_goal_date) {
        const goalDateValue = await this._resolveDate(config.count_up_goal_date);
        const goalDate = this.dateParser.parseISODate(goalDateValue);

        if (!isNaN(goalDate) && goalDate > targetDate) {
          const totalDuration = goalDate - targetDate;
          this._totalDurationMs = totalDuration;
          return Math.min(100, Math.max(0, (elapsed / totalDuration) * 100));
        }
      }

      let cycleInput = config.count_up_cycle;
      if (typeof cycleInput === 'string') {
        cycleInput = await this.templateService.resolveValue(cycleInput);
      }

      const cycleMs = parseDurationInputToMilliseconds(cycleInput);
      if (cycleMs > 0) {
        this._totalDurationMs = cycleMs;
        const cycleElapsed = elapsed % cycleMs;
        return Math.min(100, Math.max(0, (cycleElapsed / cycleMs) * 100));
      }

      return 0;
    }

    let creationDate;
    if (config.creation_date) {
      const creationDateValue = await this._resolveDate(config.creation_date);

      if (creationDateValue) {
        // Use the helper method for consistent date parsing
        creationDate = this.dateParser.parseISODate(creationDateValue);
      } else {
        creationDate = now;
      }
    } else {
      creationDate = now; // Fallback to now if somehow no creation date
    }

    const totalDuration = targetDate - creationDate;
    if (totalDuration <= 0) return 100;
    this._totalDurationMs = totalDuration;

    const elapsed = now - creationDate;
    const progress = Math.min(100, Math.max(0, (elapsed / totalDuration) * 100));

    return this.expired ? 100 : progress;
  }

  getPrimaryDisplayUnit(config: CardConfig): { value: number; unit: PrimaryUnit } {
    return primaryDisplayUnit(this.timeRemaining || this._buildZeroState(), config);
  }

  /**
   * Gets the main display value and label (enhanced for Alexa and Google Home)
   * @param {Object} config - Card configuration
   * @param {Object} hass - Home Assistant object (NEW parameter)
   * @returns {Object} - Object with value and label properties
   */
  getMainDisplay(config: CardConfig, hass?: HomeAssistant | null): { value: string; label: string } {
    const mode = this._getMode(config);
    const labelStyle = mode === 'count_up' ? 'timer' : 'mainDisplay';

    // Reuses the lookup memoised by the current pass; getMainDisplay runs on
    // the render path, which can fire several times for one update.
    const { timerData, smartTimer } = this._resolveTimerSource(config, hass ?? null);

    // TIMER ENTITY SUPPORT (including Alexa and Google timers)
    if (config.timer_entity && hass) {
      if (timerData) {
        const { hours, minutes, seconds } = this.timeRemaining;

        // Special handling for smart assistant timers
        if (timerData.isAlexaTimer || timerData.isGoogleTimer) {
          if (TimerEntityService.isTimerExpired(timerData)) {
            return { value: '🔔', label: TimerEntityService.getTimerSubtitle(timerData, false) };
          }
          if (hours > 0) return { value: hours.toString(), label: getUnitLabel('hour', hours, labelStyle) };
          if (minutes > 0) return { value: minutes.toString(), label: getUnitLabel('minute', minutes, labelStyle) };
          return { value: seconds.toString(), label: getUnitLabel('second', seconds, labelStyle) };
        }

        // Standard timer handling
        if (hours > 0) return { value: hours.toString(), label: getUnitLabel('hour', hours, 'timer') };
        if (minutes > 0) return { value: minutes.toString(), label: getUnitLabel('minute', minutes, 'timer') };
        return { value: seconds.toString(), label: getUnitLabel('second', seconds, 'timer') };
      }
    }

    // AUTO-DISCOVERY: Try smart assistant timers if enabled
    if (hass) {
      if (smartTimer) {
        const { timerData: smartTimerData } = smartTimer;
        // Cache for finished view if list empties out later
        this.lastAlexaTimerData = smartTimerData;
        // Update time remaining for proper display calculation
        this.timeRemaining = this._timerDataToCountdownState(smartTimerData);
        const { hours, minutes, seconds } = this.timeRemaining;
        if (TimerEntityService.isTimerExpired(smartTimerData)) {
          return { value: '🔔', label: TimerEntityService.getTimerSubtitle(smartTimerData, false) };
        }
        if (hours > 0) return { value: hours.toString(), label: getUnitLabel('hour', hours, labelStyle) };
        if (minutes > 0) return { value: minutes.toString(), label: getUnitLabel('minute', minutes, labelStyle) };
        return { value: seconds.toString(), label: getUnitLabel('second', seconds, labelStyle) };
      }

      // No timer found; check if auto-discovery was enabled
      if (TimerEntityService.hasAutoDiscovery(config)) {
        // Fallback: if we have a cached timer that's finished, show its finished label
        if (this.lastAlexaTimerData && TimerEntityService.isTimerExpired(this.lastAlexaTimerData)) {
          return { value: '🔔', label: TimerEntityService.getTimerSubtitle(this.lastAlexaTimerData, false) };
        }
      }
    }

    if (mode !== 'count_up' && this.expired) {
      // For auto-discovered smart assistant timers, prefer timer-style expired text and cached label if available
      if (TimerEntityService.hasAutoDiscovery(config)) {
        if (this.lastAlexaTimerData) {
          return { value: '🔔', label: TimerEntityService.getTimerSubtitle(this.lastAlexaTimerData, false) };
        }
        return { value: '🔔', label: 'Timer complete' };
      }
      return { value: 'Done', label: 'Completed!' };
    }

    const primaryUnit = this.getPrimaryDisplayUnit(config);
    return {
      value: primaryUnit.value.toString(),
      label: getUnitLabel(primaryUnit.unit, primaryUnit.value, labelStyle)
    };
  }

  /**
   * Gets the subtitle text showing time breakdown (enhanced for Alexa and Google Home)
   * @param {Object} config - Card configuration
   * @param {Object} hass - Home Assistant object
   * @param {LocalizeFunction} localize - Optional localization function
   * @returns {string} - Formatted subtitle text
   */
  getSubtitle(config: CardConfig, hass: HomeAssistant | null, localize?: LocalizeFunction, useCompact: boolean = true): string {
    const t = localize || ((key: string) => key);
    const mode = this._getMode(config);
    // Reuses the lookup memoised by the current pass, as getMainDisplay does.
    const { timerData, smartTimer } = this._resolveTimerSource(config, hass);

    // TIMER ENTITY SUPPORT (Handles explicit entity)
    if (config.timer_entity && hass) {
      if (timerData) {
        // For smart assistant timers, always use their specific subtitle logic
        if (timerData.isAlexaTimer || timerData.isGoogleTimer) {
          return TimerEntityService.getTimerSubtitle(timerData, config.show_seconds !== false, localize, useCompact, config.show_name_in_countdown !== false);
        }
        // For standard HA timers, use the timer subtitle if available
        return TimerEntityService.getTimerSubtitle(timerData, config.show_seconds !== false, localize, useCompact, config.show_name_in_countdown !== false);
      }
      return 'Timer not found';
    }

    // --- AUTO-DISCOVERY: Try smart assistant timers if enabled ---
    if (hass) {
      if (smartTimer) {
        const { timerData: smartTimerData } = smartTimer;
        // Cache for finished fallback
        this.lastAlexaTimerData = smartTimerData;
        this.timeRemaining = this._timerDataToCountdownState(smartTimerData);
        return TimerEntityService.getTimerSubtitle(smartTimerData, config.show_seconds !== false, localize, useCompact, config.show_name_in_countdown !== false);
      }

      // Check if auto-discovery was enabled but no timer found
      if (TimerEntityService.hasAutoDiscovery(config)) {
        // Fallback: if we have a cached timer that just finished, show its subtitle
        if (this.lastAlexaTimerData && TimerEntityService.isTimerExpired(this.lastAlexaTimerData)) {
          return TimerEntityService.getTimerSubtitle(this.lastAlexaTimerData, config.show_seconds !== false, localize, useCompact, config.show_name_in_countdown !== false);
        }
        // No smart timer entities were discovered at all
        return t('timer.no_timers');
      }
    }

    // --- FALLBACK TO STANDARD COUNTDOWN ---
    if (mode !== 'count_up' && this.expired) {
      const { expired_text = t('countdown.completed') } = config;
      return expired_text;
    }

    const { years, months, weeks, days, hours, minutes, seconds } = this.timeRemaining || { years: 0, months: 0, weeks: 0, days: 0, hours: 0, minutes: 0, seconds: 0 };
    const { show_years, show_months, show_weeks, show_days, show_hours, show_minutes, show_seconds, compact_format, subtitle_prefix, subtitle_suffix } = config;

    const parts = [];

    if (show_years && years > 0) parts.push({ value: years, unit: years === 1 ? t('time.year_full') : t('time.years_full') });
    if (show_months && months > 0) parts.push({ value: months, unit: months === 1 ? t('time.month_full') : t('time.months_full') });
    if (show_weeks && weeks > 0) parts.push({ value: weeks, unit: weeks === 1 ? t('time.week_full') : t('time.weeks_full') });
    if (show_days && days > 0) parts.push({ value: days, unit: days === 1 ? t('time.day_full') : t('time.days_full') });
    if (show_hours && hours > 0) parts.push({ value: hours, unit: hours === 1 ? t('time.hour_full') : t('time.hours_full') });
    if (show_minutes && minutes > 0) parts.push({ value: minutes, unit: minutes === 1 ? t('time.minute_full') : t('time.minutes_full') });
    if (show_seconds && seconds > 0) parts.push({ value: seconds, unit: seconds === 1 ? t('time.second_full') : t('time.seconds_full') });

    // Helper to apply prefix/suffix
    const applyPrefixSuffix = (text: string): string => {
      const prefix = subtitle_prefix ? `${subtitle_prefix} ` : '';
      const suffix = subtitle_suffix ? ` ${subtitle_suffix}` : '';
      return `${prefix}${text}${suffix}`;
    };

    if (parts.length === 0) {
      // Fallback: show the highest available time unit when selected units have no remaining time
      // This handles cases like: user selected only "days" but less than 24 hours remain
      // We need to calculate from total since disabled units may not be populated
      const totalMs = this.timeRemaining?.total || 0;
      if (totalMs > 0) {
        const primaryUnit = this.getPrimaryDisplayUnit(config);
        const unitLabels = {
          year: [t('time.year_full'), t('time.years_full')],
          month: [t('time.month_full'), t('time.months_full')],
          week: [t('time.week_full'), t('time.weeks_full')],
          day: [t('time.day_full'), t('time.days_full')],
          hour: [t('time.hour_full'), t('time.hours_full')],
          minute: [t('time.minute_full'), t('time.minutes_full')],
          second: [t('time.second_full'), t('time.seconds_full')],
        } as const;
        const [singular, plural] = unitLabels[primaryUnit.unit];
        return applyPrefixSuffix(`${primaryUnit.value} ${primaryUnit.value === 1 ? singular : plural}`);
      }
      // Only show "0 seconds" or "starting" if truly at zero
      if (show_seconds) return applyPrefixSuffix(`0 ${t('time.seconds_full')}`);
      return t('countdown.starting');
    }

    // If only one unit, always show full format
    if (parts.length === 1) return applyPrefixSuffix(`${parts[0].value} ${parts[0].unit}`);

    // For 2+ units, decide format:
    // - If compact_format is explicitly true, use compact
    // - If compact_format is explicitly false, use full
    // - If compact_format is undefined (auto), use compact only if 3+ units
    const useCompactFormat = compact_format === true || (compact_format !== false && parts.length >= 3);

    if (useCompactFormat) {
      const compact = parts.map(p => `${p.value}${p.unit.charAt(0)}`).join(' ');
      return applyPrefixSuffix(compact);
    }

    // Full format for 2 units
    return applyPrefixSuffix(parts.map(p => `${p.value} ${p.unit}`).join(' '));
  }

  /**
   * Converts TimerData to CountdownState for unified interface
   */
  private _timerDataToCountdownState(timerData: any): CountdownState {
    const units = parseSecondsToUnits(timerData.remaining);
    return {
      years: 0,
      months: 0,
      weeks: 0,
      days: units.days,
      hours: units.hours,
      minutes: units.minutes,
      seconds: units.seconds,
      total: timerData.remaining * MS_PER_SECOND // ms for consistency
    };
  }

  /**
   * Gets current time remaining
   * @returns {Object} - Time remaining object
   */
  /**
   * Total length of the progress window in milliseconds, as of the last
   * calculateProgress() call. Returns 0 when the window is unbounded.
   */
  getTotalDurationMs(): number {
    return this._totalDurationMs;
  }

  getTimeRemaining(): CountdownState {
    return this.timeRemaining;
  }

  /**
   * Is there nothing to count right now? What `hide_when_inactive` hides on.
   *
   * Count down: once the target date has passed. Count up: before the start
   * date, and past the goal date when one is set - a count-up with no goal
   * runs forever and is never idle.
   *
   * A card with no target_date is never idle: timer cards are driven by an
   * entity rather than a date, and a half-configured card vanishing out of the
   * editor would be worse than an empty one sitting there.
   */
  async isInactive(config: CardConfig): Promise<boolean> {
    if (!config.target_date) return false;

    const targetValue = await this._resolveDate(config.target_date);
    if (!targetValue) return false;
    const target = this.dateParser.parseISODate(targetValue);
    if (isNaN(target)) return false;

    const now = Date.now();
    if (this._getMode(config) !== 'count_up') return now >= target;

    if (now < target) return true;
    if (!config.count_up_goal_date) return false;

    const goalValue = await this._resolveDate(config.count_up_goal_date);
    if (!goalValue) return false;
    const goal = this.dateParser.parseISODate(goalValue);
    return !isNaN(goal) && now >= goal;
  }

  /**
   * Gets expired status
   * @returns {boolean} - Whether countdown has expired
   */
  isExpired(): boolean {
    return this.expired;
  }

  /**
   * Gets available Alexa timers for debugging/info
   * @param {Object} hass - Home Assistant object
   * @returns {string[]} - Array of Alexa timer entity IDs
   */
  getAvailableAlexaTimers(hass: HomeAssistant | null): string[] {
    if (!hass) return [];
    return TimerEntityService.discoverAlexaTimers(hass);
  }

  /**
   * Gets available Google Home timers for debugging/info
   * @param {Object} hass - Home Assistant object
   * @returns {string[]} - Array of Google Home timer entity IDs
   */
  getAvailableGoogleTimers(hass: HomeAssistant | null): string[] {
    if (!hass) return [];
    return TimerEntityService.discoverGoogleTimers(hass);
  }

  /**
   * Get the current timer entity being used (for default actions)
   */
  getCurrentTimerEntity(config: any, hass: any): string | null {
    // If explicit timer entity is configured, use it
    if (config.timer_entity) {
      return config.timer_entity;
    }

    // If auto-discovery is enabled, try to find the best smart assistant timer
    if (TimerEntityService.hasAutoDiscovery(config) && hass) {
      let smartTimers: string[] = [];

      // Discover Alexa timers if enabled
      if (config.auto_discover_alexa) {
        const alexaTimers = TimerEntityService.discoverAlexaTimers(hass);
        smartTimers.push(...alexaTimers);
      }

      // Discover Google Home timers if enabled
      if (config.auto_discover_google) {
        const googleTimers = TimerEntityService.discoverGoogleTimers(hass);
        smartTimers.push(...googleTimers);
      }

      if (config.auto_discover_voice_satellite) {
        smartTimers.push(...TimerEntityService.discoverVoiceSatelliteTimers(hass));
      }

      if (config.auto_discover_timers) {
        smartTimers.push(...TimerEntityService.discoverStandardTimers(hass, undefined, config.timer_entities));
      }

      if (smartTimers.length > 0) {
        // Find the first active timer, or return the first timer if none are active
        for (const entityId of smartTimers) {
          const timerData = TimerEntityService.getTimerData(entityId, hass);
          if (timerData && timerData.isActive) {
            return entityId;
          }
        }
        // No active timers found, return the first one
        return smartTimers[0];
      }
    }

    return null;
  }
}
