import { CardConfig, HomeAssistant } from '../types/index';
import { StandardTimerService } from './StandardTimer';
import { AlexaTimerService } from './AlexaTimer';
import { GoogleTimerService } from './GoogleTimer';
import { VoiceSatelliteTimerService } from './VoiceSatelliteTimer';
import { TimerListService } from './TimerList';
import { LocalizeFunction } from '../utils/localize';

export interface TimerData {
  isActive: boolean;
  isPaused: boolean;
  duration: number; // in seconds
  remaining: number; // in seconds
  finishesAt: Date | null;
  progress: number; // 0-100
  finished?: boolean; // explicit finished flag (Alexa)
  // NEW: Alexa-specific properties
  isAlexaTimer?: boolean;
  alexaDevice?: string;
  timerLabel?: string;
  // Enhanced Alexa properties
  timerStatus?: "ON" | "OFF" | "PAUSED"; // Precise status from attributes
  userDefinedLabel?: string; // User-defined timer label (e.g., "Pizza")
  // NEW: Google Home specific properties
  isGoogleTimer?: boolean;
  // Voice timers: assist_satellite active_timers, or a timer_list entity
  isVoiceSatelliteTimer?: boolean;
  googleTimerId?: string; // Google Home timer_id for tracking
  googleTimerStatus?: "none" | "set" | "ringing" | "paused"; // Google Home timer status (includes ringing)
  // Set only by the list parsers (see listTimers). The single-timer path leaves
  // these undefined, because there the card already knows which entity it asked
  // about and has no second timer to tell this one apart from.
  timerId?: string;   // Stable per-timer id: Alexa id, Google timer_id
  entityId?: string;  // Entity this timer was read from
  deviceName?: string; // Device the timer belongs to, for rows spanning devices
}

/**
 * TimerEntityService - Enhanced with Amazon Alexa & Google Home Timer support
 * Handles Home Assistant timer entity integration including Alexa Media Player and Google Home timers
 * Acts as orchestrator between StandardTimer, AlexaTimer, and GoogleTimer services
 */
export class TimerEntityService {
  
  /**
   * Checks if an entity ID is a timer entity (including Alexa and Google timers)
   * @param entityId - Entity ID to check
   * @returns boolean - Whether the entity is a timer
   */
  static isTimerEntity(entityId: string): boolean {
    if (!entityId) return false;
    
    // Standard HA timers
    if (entityId.startsWith('timer.')) return true;

    // Voice Satellite: timers ride on the satellite entity itself
    if (this.isVoiceSatelliteTimer(entityId)) return true;

    // Timer lists hold their timers behind a websocket subscription
    if (TimerListService.isTimerList(entityId)) return true;
    
    // Alexa Media Player timer sensors
    if (entityId.includes('_next_timer') || 
        entityId.includes('alexa_timer') || 
        (entityId.startsWith('sensor.') && entityId.includes('timer'))) {
      return true;
    }
    
    // Google Home timer sensors (ha-google-home integration)
    // Pattern: sensor.{device_name}_timers
    if (entityId.startsWith('sensor.') && entityId.endsWith('_timers')) {
      return true;
    }
    
    // Fallback for Google Home timers that might have different patterns
    if (entityId.includes('google_home') && entityId.includes('timer')) {
      return true;
    }
    
    return false;
  }

  /**
   * Checks if entity is an Alexa timer specifically
   * @param entityId - Entity ID to check
   * @param hass - When given, the entity registry decides, so a localized ID (#68) is still found
   * @returns boolean - Whether this is an Alexa timer
   */
  static isAlexaTimer(entityId: string, hass?: HomeAssistant): boolean {
    // Alexa Media Player names the sensor in the user's language
    // (sensor.kueche_nachster_timer), but its translation_key stays "next_timer".
    const reg = hass?.entities?.[entityId];
    if (reg?.platform === 'alexa_media') return reg.translation_key === 'next_timer';
    return entityId.includes('_next_timer') ||
           entityId.includes('alexa_timer') || 
           (entityId.startsWith('sensor.') && entityId.includes('alexa') && entityId.includes('timer'));
  }

  /**
   * Checks if entity is a Google Home timer specifically
   * @param entityId - Entity ID to check
   * @returns boolean - Whether this is a Google Home timer
   */
  static isVoiceSatelliteTimer(entityId: string): boolean {
    return VoiceSatelliteTimerService.isVoiceSatelliteTimer(entityId);
  }

  /**
   * Checks if entity is a Google Home timer specifically
   * @param entityId - Entity ID to check
   * @returns boolean - Whether this is a Google Home timer
   */
  static isGoogleTimer(entityId: string): boolean {
    // Primary pattern for ha-google-home integration: sensor.{device_name}_timers
    if (entityId.startsWith('sensor.') && entityId.endsWith('_timers')) {
      return true;
    }
    
    // Secondary patterns for Google Home timers
    return entityId.includes('google_home') && entityId.includes('timer');
  }

  /**
   * Gets timer data from a Home Assistant timer entity (including Alexa and Google timers)
   * @param entityId - Timer entity ID
   * @param hass - Home Assistant object
   * @returns TimerData object with timer information
   */
  static getTimerData(entityId: string, hass: HomeAssistant): TimerData | null {
    if (!hass || !entityId || !this.isTimerEntity(entityId)) {
      return null;
    }

    const entity = hass.states[entityId];
    if (!entity) {
      return null;
    }

    // Before the Alexa check, whose name heuristics could claim a list id
    if (TimerListService.isTimerList(entityId)) {
      return TimerListService.getTimerListData(entityId, hass);
    }

    // Handle Alexa timers
    if (this.isAlexaTimer(entityId, hass)) {
      return AlexaTimerService.getAlexaTimerData(
        entityId, 
        entity, 
        hass,
        this.isISOTimestamp,
        this.parseDuration
      );
    }

    // Handle Google Home timers
    if (this.isGoogleTimer(entityId)) {
      return GoogleTimerService.getGoogleTimerData(
        entityId,
        entity,
        hass,
        this.parseDuration
      );
    }

    // Handle Voice Satellite timers
    if (this.isVoiceSatelliteTimer(entityId)) {
      return VoiceSatelliteTimerService.getVoiceSatelliteTimerData(entityId, entity);
    }

    // Handle standard HA timers
    return StandardTimerService.getStandardTimerData(
      entityId, 
      entity, 
      this.parseDuration
    );
  }
  /**
   * Every timer held by one entity, where getTimerData() returns only the timer
   * that best represents it.
   *
   * Alexa and Google devices can each run several timers at once and publish all
   * of them, so those expand into as many entries as they hold. A standard
   * timer.* entity is one timer by definition, so it yields at most one, and
   * only when there is something to show.
   *
   * @param entityId - Timer entity ID
   * @param hass - Home Assistant object
   * @returns TimerData[] - Live timers on this entity, unsorted
   */
  static listTimers(entityId: string, hass: HomeAssistant): TimerData[] {
    if (!hass || !entityId || !this.isTimerEntity(entityId)) {
      return [];
    }

    const entity = hass.states[entityId];
    if (!entity) {
      return [];
    }

    if (TimerListService.isTimerList(entityId)) {
      return TimerListService.parseAllTimers(entityId, hass);
    }

    if (this.isAlexaTimer(entityId, hass)) {
      return AlexaTimerService.parseAllTimers(entityId, entity, hass);
    }

    if (this.isGoogleTimer(entityId)) {
      return GoogleTimerService.parseAllTimers(entityId, entity, this.parseDuration);
    }

    if (this.isVoiceSatelliteTimer(entityId)) {
      return VoiceSatelliteTimerService.parseAllTimers(entityId, entity);
    }

    const standard = StandardTimerService.getStandardTimerData(
      entityId,
      entity,
      this.parseDuration
    );
    if (!standard || (!standard.isActive && !standard.isPaused)) {
      return [];
    }

    return [{
      ...standard,
      timerId: entityId,
      entityId,
      deviceName: entity.attributes?.friendly_name || entityId,
      userDefinedLabel: standard.userDefinedLabel ?? entity.attributes?.friendly_name,
    }];
  }

  /**
   * AUTO-DISCOVERY: Attempts to find Alexa timer entities in Home Assistant
   * @param hass - Home Assistant object
   * @returns string[] - Array of potential Alexa timer entity IDs
   */
  static discoverAlexaTimers(hass: HomeAssistant, onCandidate?: (entityId: string) => void): string[] {
    return AlexaTimerService.discoverAlexaTimers(
      hass, 
      (entityId: string) => this.isAlexaTimer(entityId, hass), 
      (entityId: string, hass: HomeAssistant) => this.getTimerData(entityId, hass),
      onCandidate
    );
  }

  /**
   * AUTO-DISCOVERY: Attempts to find Google Home timer entities in Home Assistant
   * @param hass - Home Assistant object
   * @returns string[] - Array of potential Google Home timer entity IDs
   */
  static discoverGoogleTimers(hass: HomeAssistant, onCandidate?: (entityId: string) => void): string[] {
    return GoogleTimerService.discoverGoogleTimers(
      hass,
      (entityId: string) => this.isGoogleTimer(entityId),
      (entityId: string, hass: HomeAssistant) => this.getTimerData(entityId, hass),
      onCandidate
    );
  }

  /**
   * AUTO-DISCOVERY: every voice satellite that can hold timers, whether it
   * publishes them on its assist_satellite entity or in a timer list
   * (ESPHome satellites and Voice PE, Home Assistant 2026.12+).
   * @param hass - Home Assistant object
   * @returns string[] - Entity ids currently holding timers
   */
  static discoverVoiceSatelliteTimers(
    hass: HomeAssistant,
    onCandidate?: (entityId: string) => void
  ): string[] {
    return [
      ...VoiceSatelliteTimerService.discoverVoiceSatelliteTimers(hass, onCandidate),
      ...TimerListService.discoverTimerLists(hass, onCandidate),
    ];
  }

  /**
   * AUTO-DISCOVERY: Home Assistant's own timer helpers, the `timer.*` domain.
   *
   * A helper is one of three states: idle, active or paused. Only the last two
   * hold anything to show, but an idle helper is exactly the entity that
   * changes when someone starts it, so it is watched rather than listed - the
   * same contract the Voice Satellite discovery follows.
   *
   * `only` narrows discovery to the helpers a user picked. Left empty - which
   * is what an untouched config carries - every timer.* helper is discovered.
   *
   * @param hass - Home Assistant object
   * @param onCandidate - Called for every helper worth watching
   * @param only - Helper entity ids to limit discovery to
   * @returns string[] - Helper entity ids currently running or paused
   */
  static discoverStandardTimers(
    hass: HomeAssistant,
    onCandidate?: (entityId: string) => void,
    only?: string[]
  ): string[] {
    if (!hass || !hass.states) return [];

    const wanted = Array.isArray(only) && only.length > 0 ? new Set(only) : null;
    const found: string[] = [];

    for (const entityId in hass.states) {
      if (!entityId.startsWith('timer.')) continue;
      if (wanted && !wanted.has(entityId)) continue;

      onCandidate?.(entityId);

      const state = hass.states[entityId]?.state;
      if (state === 'active' || state === 'paused') {
        found.push(entityId);
      }
    }

    return found;
  }

  /**
   * Is this card sourcing its timers from discovery at all?
   *
   * One answer for every caller: the predicate used to be written out at each
   * site as `auto_discover_alexa || auto_discover_google`, which silently left
   * Voice Satellite cards out of the fallbacks that used it.
   */
  static hasAutoDiscovery(config: CardConfig): boolean {
    return !!(config.auto_discover_alexa
      || config.auto_discover_google
      || config.auto_discover_voice_satellite
      || config.auto_discover_timers);
  }

  /**
   * Checks if a string is an ISO timestamp
   * @param str - String to check
   * @returns boolean - Whether string is ISO timestamp
   */
  private static isISOTimestamp(str: string): boolean {
    // Check for ISO 8601 format
    const isoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?([+-]\d{2}:\d{2}|Z)?$/;
    return isoRegex.test(str);
  }

  /**
   * Parses duration from various formats (seconds, HH:MM:SS, etc.)
   * @param duration - Duration value to parse
   * @returns number - Duration in seconds
   */
  private static parseDuration(duration: any): number {
    if (typeof duration === 'number') {
      return duration;
    }

    if (typeof duration !== 'string') {
      return 0;
    }

    // Handle HH:MM:SS format
    if (duration.includes(':')) {
      const parts = duration.split(':').map(Number);
      if (parts.length === 3) {
        // HH:MM:SS
        return parts[0] * 3600 + parts[1] * 60 + parts[2];
      } else if (parts.length === 2) {
        // MM:SS
        return parts[0] * 60 + parts[1];
      }
    }

    // Try to parse as number (seconds)
    const seconds = parseFloat(duration);
    return isNaN(seconds) ? 0 : seconds;
  }

  /**
   * Formats remaining time as human-readable string
   * @param remaining - Remaining time in seconds
   * @param showSeconds - Whether to include seconds in output
   * @param localize - Optional localization function for time unit labels
   * @param useCompact - Whether to use compact format (e.g., "5h30m") vs full format (e.g., "5 hours 30 minutes")
   * @returns string - Formatted time string
   */
  static formatRemainingTime(
    remaining: number,
    showSeconds: boolean = true,
    localize?: LocalizeFunction,
    useCompact: boolean = true
  ): string {
    if (remaining <= 0) {
      return '0:00';
    }

    const hours = Math.floor(remaining / 3600);
    const minutes = Math.floor((remaining % 3600) / 60);
    const seconds = Math.floor(remaining % 60);

    if (useCompact) {
      // Compact format: 5h 30m 25s (with spaces between units)
      const h = localize ? localize('time.hour_compact') : 'h';
      const m = localize ? localize('time.minute_compact') : 'm';
      const s = localize ? localize('time.second_compact') : 's';

      if (hours > 0) {
        if (showSeconds) {
          return `${hours}${h} ${minutes.toString().padStart(2, '0')}${m} ${seconds.toString().padStart(2, '0')}${s}`;
        } else {
          return `${hours}${h} ${minutes.toString().padStart(2, '0')}${m}`;
        }
      } else {
        if (showSeconds) {
          return `${minutes}${m} ${seconds.toString().padStart(2, '0')}${s}`;
        } else {
          return `${minutes}${m}`;
        }
      }
    } else {
      // Full format: 5 hours 30 minutes 25 seconds
      const parts: string[] = [];

      if (hours > 0) {
        const hourUnit = localize 
          ? (hours === 1 ? localize('time.hour_full') : localize('time.hours_full'))
          : (hours === 1 ? 'hour' : 'hours');
        parts.push(`${hours} ${hourUnit}`);
      }

      if (minutes > 0) {
        const minUnit = localize
          ? (minutes === 1 ? localize('time.minute_full') : localize('time.minutes_full'))
          : (minutes === 1 ? 'minute' : 'minutes');
        parts.push(`${minutes} ${minUnit}`);
      }

      if (showSeconds && seconds > 0) {
        const secUnit = localize
          ? (seconds === 1 ? localize('time.second_full') : localize('time.seconds_full'))
          : (seconds === 1 ? 'second' : 'seconds');
        parts.push(`${seconds} ${secUnit}`);
      }

      if (parts.length === 0) {
        return '0 ' + (localize ? localize('time.minutes_full') : 'minutes');
      }

      return parts.join(' ');
    }
  }

  /**
   * Gets appropriate title text for timer entity (enhanced for Alexa and Google Home)
   * @param entityId - Timer entity ID
   * @param hass - Home Assistant object
   * @param customTitle - Custom title override
   * @returns string - Title text
   */
  static getTimerTitle(entityId: string, hass: HomeAssistant, customTitle?: string): string {
    if (customTitle) {
      return customTitle;
    }

    if (!hass || !entityId) {
      return 'Timer';
    }

    const entity = hass.states[entityId];
    if (!entity) {
      return 'Timer';
    }

    if (TimerListService.isTimerList(entityId)) {
      return TimerListService.getTimerListData(entityId, hass)?.userDefinedLabel
        || entity.attributes.friendly_name || 'Voice Satellite';
    }

    // Handle Alexa timers
    if (this.isAlexaTimer(entityId, hass)) {
      const timerData = AlexaTimerService.getAlexaTimerData(
        entityId, 
        entity, 
        hass,
        this.isISOTimestamp,
        this.parseDuration
      );
      if (timerData?.timerLabel) {
        return timerData.timerLabel;
      }
      return this.formatAlexaTimerName(entityId);
    }

    // Handle Google Home timers
    if (this.isGoogleTimer(entityId)) {
      const timerData = GoogleTimerService.getGoogleTimerData(
        entityId,
        entity,
        hass,
        this.parseDuration
      );
      if (timerData?.userDefinedLabel) {
        return timerData.userDefinedLabel;
      }
      return this.formatGoogleTimerName(entityId);
    }

    // Handle Voice Satellite timers
    if (this.isVoiceSatelliteTimer(entityId)) {
      const timerData = VoiceSatelliteTimerService.getVoiceSatelliteTimerData(entityId, entity);
      if (timerData?.userDefinedLabel) {
        return timerData.userDefinedLabel;
      }
      return entity.attributes.friendly_name || 'Voice Satellite';
    }

    // Use friendly name or fall back to entity ID
    return entity.attributes.friendly_name || entityId.replace('timer.', '').replace(/_/g, ' ');
  }

  /**
   * Formats Alexa timer name from entity ID
   * @param entityId - Entity ID
   * @returns string - Formatted name
   */
  private static formatAlexaTimerName(entityId: string): string {
    return entityId
      .replace(/^sensor\./, '')
      .replace(/_next_timer$/, '')
      .replace(/_timer$/, '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase());
  }

  /**
   * Formats Google Home timer name from entity ID
   * @param entityId - Entity ID
   * @returns string - Formatted name
   */
  private static formatGoogleTimerName(entityId: string): string {
    return entityId
      .replace(/^sensor\./, '')
      .replace(/_timers$/, '')
      .replace(/_/g, ' ')
      .replace(/\b\w/g, l => l.toUpperCase()) + ' Timers';
  }

  /**
   * Checks if a timer is expired
   * @param timerData - Timer data object
   * @returns boolean - Whether the timer is expired
   */
  static isTimerExpired(timerData: TimerData): boolean {
    if (!timerData) return false;
    
    if (timerData.isAlexaTimer) {
      return !!timerData.finished || (timerData.remaining === 0 && timerData.progress >= 100);
    }
    
    if (timerData.isGoogleTimer) {
      return !!timerData.finished || (timerData.remaining === 0 && timerData.progress >= 100);
    }
    
    // Standard HA timer
    return !timerData.isActive && !timerData.isPaused && timerData.progress >= 100;
  }

  /**
   * Gets subtitle text for timer display
   * @param timerData - Timer data object
   * @param showSeconds - Whether to show seconds in display
   * @param localize - Localization function for translating status text
   * @param useCompact - Whether to use compact format for time (default: true)
   * @param showName - false leaves the timer's name and device out (show_name_in_countdown)
   * @returns string - Subtitle text
   */
  static getTimerSubtitle(
    timerData: TimerData,
    showSeconds: boolean = true,
    localize?: LocalizeFunction,
    useCompact: boolean = true,
    showName: boolean = true
  ): string {
    if (!timerData) {
      return 'Timer not found';
    }

    // Use localize if provided, otherwise provide backward compatibility
    const t = localize || ((key: string) => key);

    // show_name_in_countdown: false - the header already names the timer, so
    // the line carries the status alone. Only Alexa and Google lines name
    // anything; an idle one falls through to its usual "no timers" text.
    if (!showName && (timerData.isAlexaTimer || timerData.isGoogleTimer)) {
      const time = this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact);
      if (timerData.finished || timerData.googleTimerStatus === 'ringing') return t('timer.complete');
      if (timerData.isActive && timerData.remaining > 0) return t('timer.remaining', { time });
      if (timerData.isPaused && timerData.remaining > 0) return t('timer.paused_without_label', { time });
      if (timerData.remaining === 0 && timerData.progress >= 100) return t('timer.complete');
    }

    if (timerData.isAlexaTimer) {
      if (timerData.finished) {
        return timerData.userDefinedLabel
          ? t('timer.complete_with_label', { label: timerData.userDefinedLabel })
          : t('timer.complete');
      }

      if (timerData.isActive && timerData.remaining > 0) {
        const remaining = this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact);
        return timerData.userDefinedLabel
          ? t('timer.remaining_with_label', { time: remaining, label: timerData.userDefinedLabel })
          : timerData.alexaDevice
          ? t('timer.remaining_with_device', { time: remaining, device: timerData.alexaDevice })
          : t('timer.remaining', { time: remaining });
      }

      if (timerData.isPaused && timerData.remaining > 0) {
        const remaining = this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact);
        return timerData.userDefinedLabel
          ? t('timer.paused_with_time', { label: timerData.userDefinedLabel, time: remaining })
          : timerData.alexaDevice
          ? t('timer.paused_alexa', { device: timerData.alexaDevice, time: remaining })
          : t('timer.paused_without_label', { time: remaining });
      }

      if (timerData.finished || (timerData.remaining === 0 && timerData.progress >= 100)) {
        return timerData.userDefinedLabel
          ? t('timer.complete_with_label', { label: timerData.userDefinedLabel })
          : t('timer.complete');
      }

      return timerData.alexaDevice
        ? t('timer.no_timers_device', { device: timerData.alexaDevice })
        : t('timer.no_timers');
    }

    if (timerData.isGoogleTimer) {
      const isRinging = timerData.googleTimerStatus === 'ringing';

      if (timerData.finished || isRinging) {
        return timerData.userDefinedLabel
          ? t('timer.complete_with_label', { label: timerData.userDefinedLabel })
          : t('timer.complete');
      }

      if (timerData.isActive && timerData.remaining > 0) {
        const remaining = this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact);
        return timerData.userDefinedLabel
          ? t('timer.remaining_with_label', { time: remaining, label: timerData.userDefinedLabel })
          : t('timer.remaining_with_device', { time: remaining, device: 'Google Home' });
      }

      if (timerData.isPaused && timerData.remaining > 0) {
        const remaining = this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact);
        return timerData.userDefinedLabel
          ? t('timer.paused_with_time', { label: timerData.userDefinedLabel, time: remaining })
          : t('timer.google_paused', { time: remaining });
      }

      if (timerData.finished || isRinging || (timerData.remaining === 0 && timerData.progress >= 100)) {
        return timerData.userDefinedLabel
          ? t('timer.complete_with_label', { label: timerData.userDefinedLabel })
          : t('timer.complete');
      }

      return t('timer.no_timers_google');
    }

    // Standard HA timer
    if (timerData.isActive) {
      return t('timer.remaining', { time: this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact) });
    }

    if (timerData.isPaused) {
      return t('timer.paused_time_left', { time: this.formatRemainingTime(timerData.remaining, showSeconds, localize, useCompact) });
    }

    if (timerData.duration > 0) {
      return t('timer.ready_with_time', { time: this.formatRemainingTime(timerData.duration, showSeconds, localize, useCompact) });
    }

    return t('timer.timer_ready');
  }

  /**
   * Gets timer state color based on status
   * @param timerData - Timer data object
   * @param defaultColor - Default color if no specific state
   * @returns string - Color hex value
   */
  static getTimerStateColor(timerData: TimerData, defaultColor: string = '#4caf50'): string {
    if (!timerData) return defaultColor;
    
    if (timerData.isAlexaTimer) {
      if (timerData.isActive && timerData.remaining > 0) {
        return '#00d4ff'; // Alexa blue
      }
      
      if (this.isTimerExpired(timerData)) {
        return '#ff4444'; // Red for expired
      }
      
      return '#888888'; // Gray for inactive
    }

    if (timerData.isGoogleTimer) {
      if (timerData.isActive && timerData.remaining > 0) {
        return '#34a853'; // Google green
      }
      
      if (this.isTimerExpired(timerData)) {
        return '#ff4444'; // Red for expired
      }
      
      return '#888888'; // Gray for inactive
    }
    
    // Standard HA timer colors
    if (timerData.isActive) {
      return '#4caf50'; // Green for active
    }
    
    if (timerData.isPaused) {
      return '#ff9800'; // Orange for paused
    }
    
    if (this.isTimerExpired(timerData)) {
      return '#f44336'; // Red for expired
    }
    
    return '#9e9e9e'; // Gray for idle
  }
}