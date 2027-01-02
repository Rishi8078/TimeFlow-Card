//TimeFlowCard.ts
import { LitElement, html, css, TemplateResult, CSSResult, nothing } from 'lit';
import { property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { TimerEntityService, TimerData } from '../services/Timer';
import { DateParser } from '../utils/DateParser';
import { ConfigValidator, ValidationResult, ValidationError } from '../utils/ConfigValidator';
import { TemplateService } from '../services/TemplateService';
import { TimerListService, TIMER_LIST_FEATURE } from '../services/TimerList';
import { CountdownService, primaryDisplayUnit, listyRowLook, listyIsIdle, ListyLook } from '../services/CountdownService';
import { StyleManager } from '../utils/StyleManager';
import { setupLocalize, LocalizeFunction } from '../utils/localize';
import { HomeAssistant, CountdownState, CardConfig, ActionHandlerEvent, ListRow, ListRowKind, ListRowControls, ListEntryConfig } from '../types/index';
import { createActionHandler, createHandleAction } from '../utils/action-handler';
import { getLocalizedEventyLabel, parseSecondsToUnits } from '../utils/TimeUtils';
import '../utils/ErrorDisplay';
import { CountdownScheduler, WakePlan, IDLE_WAKE_CAP_MS } from '../utils/CountdownScheduler';
import { Snowfall } from '../utils/Snowfall';
import { combineCountdownEntries, countdownEntriesEqual, parseCountdownTemplate } from '../utils/CountdownTemplate';

// Minimal-square defaults. The style is designed around a thick ring with a
// single value inside it; the type scale in _renderMinimalSquareCard() is
// anchored to MINIMAL_SQUARE_DEFAULT_SIZE.
const MINIMAL_SQUARE_DEFAULT_SIZE = 100;
const MINIMAL_SQUARE_DEFAULT_STROKE = 14;
const MINIMAL_SQUARE_MIN_SIZE = 48;
const MINIMAL_SQUARE_MAX_SIZE = 400;
const MINIMAL_SQUARE_TRACK_COLOR = 'rgba(255, 255, 255, 0.08)';

// Gridy 'auto' dot sizing. One dot per unit of the timeframe, with the unit
// chosen so the grid stays readable: never fewer than MIN dots, and capped at
// MAX so a long window can't put thousands of nodes in the DOM.
const GRID_DOT_UNIT_MS: Record<string, number> = {
  minute: 60000,
  hour: 3600000,
  day: 86400000,
  week: 604800000,
  month: 2629800000,   // average Gregorian month
};
// Finest unit first: 'auto' walks up until the dot count fits under
// GRID_DOT_PREFERRED, so a fortnight lands on days rather than weeks.
const GRID_DOT_UNIT_ORDER = ['minute', 'hour', 'day', 'week', 'month'] as const;
const GRID_DOT_MIN = 4;
const GRID_DOT_PREFERRED = 100;
const GRID_DOT_MAX = 200;
const GRID_ROW_MAX = 50;
const GRID_DOT_SIZE_DEFAULT = 10;
const GRID_DOT_SIZE_MIN = 4;


// How far +/- moves a timer from a timer_controls row.
const LISTY_CONTROL_STEP_SECONDS = 300;

// Listy progress ring: 2 * pi * r for the r=16 circle drawn in _renderListyRing.
const LISTY_RING_CIRCUMFERENCE = 100.53;

/** The fields of a pinned countdown that accept a template or an entity id. */
const ENTRY_TEMPLATE_KEYS = [
  'target_date', 'creation_date', 'count_up_goal_date', 'count_up_cycle',
  'timer_entity', 'title', 'subtitle', 'expired_text',
  'header_icon', 'header_icon_color', 'header_icon_background',
  'background_color', 'text_color', 'progress_color',
] as const;
const GRID_DOT_SIZE_MAX = 40;


export class TimeFlowCard extends LitElement {
  public static async getConfigElement(): Promise<HTMLElement> {
    return document.createElement('timeflow-card-editor');
  }

  // Reactive properties to trigger updates
  @property({ type: Object }) hass: HomeAssistant | null = null;
  @property({ type: Object }) config: CardConfig = TimeFlowCard.getStubConfig();

  // Internal reactive state for resolved config props and countdown state
  @state() private _resolvedConfig: CardConfig = TimeFlowCard.getStubConfig();
  @state() private _progress: number = 0;
  @state() private _totalDurationMs: number = 0;
  // Not @state: nothing renders from it, so making it reactive only forced a
  // repaint every tick. Kept because it is useful when debugging a card.
  private _countdown: CountdownState = {
    years: 0,
    months: 0,
    weeks: 0,
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 0,
    total: 0
  };
  // The one value that decides whether anything visible changed. Assigning an
  // identical string is a no-op for Lit, so an unchanged countdown costs no
  // repaint at all. Mirrors how ha-clock-card-digital stores formatted parts
  // rather than a composite object.
  @state() private _displaySignature: string = '';

  // Rows for the 'listy' style: every live timer the card can see plus any
  // countdowns pinned through `countdowns`, already sorted, capped and resolved
  // display strings. Left empty for every other style, which never asks for
  // more than one timer and should not pay to enumerate the rest. Not @state:
  // it is rebuilt every pass, and _displaySignature already repaints on change.
  private _listRows: ListRow[] = [];

  // Timer rows only, kept alongside _listRows so the wake plan can find the
  // soonest deadline without re-parsing the display strings.
  private _listTimers: TimerData[] = [];

  // Soonest moment a pinned row reaches zero, in ms from the last pass, or null.
  // Pinned rows are not in _listTimers, so the wake plan needs this separately.
  private _listEntryDeadlineMs: number | null = null;

  @state() private _expired: boolean = false;
  // Set by Home Assistant on every card while a dashboard is being edited, so
  // hide_when_inactive can keep the card reachable in the editor.
  @property({ type: Boolean }) public editMode = false;
  @state() private _hidden: boolean = false;
  // The row whose controls are open in a timer_controls list, by row key.
  @state() private _expandedRowKey: string | null = null;
  @state() private _validationResult: ValidationResult | null = null;
  @state() private _initialized: boolean = false; // Track initialization
  @state() private _localize: LocalizeFunction | null = null; // Localization function

  // Guards requestRecompute() so a burst of template results collapses into one pass.
  private _recomputePending: boolean = false;
  // Timer list changes arrive over the websocket, not as a hass change.
  private _onTimerListChange = (): void => this.requestRecompute();

  // Entities whose state this card's output depends on, rebuilt each pass, plus
  // an escape hatch for when that set cannot be known (a domain-wide or
  // unrestricted template listener).
  private _watchedEntities: string[] = [];
  private _watchAllEntities: boolean = false;

  // Timer ID
  // Owns the wake timer and the backoff; released on hostDisconnected.
  private readonly _scheduler: CountdownScheduler = new CountdownScheduler(
    this,
    () => { this._updateCountdownAndRender(); },
    () => this._buildWakePlan()
  );

  // Services instances (could be injected if needed)
  private templateService = new TemplateService();
  private countdownService = new CountdownService(this.templateService, DateParser);
  // A second countdown, used only to evaluate the entries pinned into a 'listy'
  // card. Kept apart from countdownService so resolving someone's target_date
  // for a row cannot disturb the state the card itself renders from.
  private _entryCountdown = new CountdownService(this.templateService, DateParser);
  private styleManager = new StyleManager();

  static get styles(): CSSResult {
    return css`
      :host([hidden]) {
        display: none;
      }

      /* snow: true. Drawn over the card, never in the way of a tap. */
      .timeflow-snow {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        border-radius: inherit;
        pointer-events: none;
        z-index: 1;
      }
      :host {
        display: block;
        /* Home Assistant's own body font, so the card reads as part of the
           dashboard rather than in a stack of its own. The old hardcoded list
           is kept as the fallback for frontends without the token. */
        font-family: var(--ha-font-family-body, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', 'Fira Sans', 'Droid Sans', 'Helvetica Neue', sans-serif);
        color: var(--primary-text-color, #222);
        --progress-color: var(--progress-color, #4caf50);
      }
      
      /* FIXED: Set initial background immediately to prevent white flash */
      ha-card {
        display: flex;
        flex-direction: column;
        padding: 0;
        /* Use HA theme border-radius: defaults to 12px, respects user theme */
        border-radius: var(--ha-card-border-radius, var(--ha-border-radius-lg, 12px));
        position: relative;
        overflow: hidden;
        /* Use HA theme background: respects user theme changes */
        background: var(--ha-card-background, var(--card-background-color, var(--secondary-background-color, transparent)));
        /* Use HA theme box-shadow: respects user theme */
        box-shadow: var(--ha-card-box-shadow, 0 2px 10px rgba(0, 0, 0, 0.1));
        /* Use HA theme border: respects user theme */
        border-width: var(--ha-card-border-width, 1px);
        border-style: solid;
        border-color: var(--ha-card-border-color, var(--divider-color, #e0e0e0));
        /* REMOVED: transition that causes flash - only animate specific properties if needed */
        /* transition: background-color 0.3s ease; */
        /* min-height removed - let content determine height, especially for eventy style */
        user-select: none; /* Prevent text selection during interactions */
      }
      
      /* Classic style needs minimum height, but compact styles should auto-size */
      ha-card:not(:has(.card-content-list)):not(:has(.card-content-compact)):not(:has(.card-content-gridy)):not(:has(.card-content-minimal-square)):not(:has(.card-content-listy)) {
        min-height: 120px;
      }
      
      /* Make card interactive when actions are configured */
      ha-card[actionHandler] {
        cursor: pointer;
      }
      
      ha-card[actionHandler]:hover {
        transform: translateY(-1px);
        box-shadow: 0 4px 15px rgba(0, 0, 0, 0.15);
        transition: transform 0.2s ease, box-shadow 0.2s ease;
      }
      
      ha-card[actionHandler]:active {
        transform: translateY(0);
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
      }
      
      /* Error message styling */
      .error {
        color: #721c24;
        padding: 12px;
        border-radius: 16px;
        white-space: pre-wrap;
        word-break: break-word;
      }
      
      /* FIXED: Only show card after initialization to prevent white flash */
      ha-card:not(.initialized) {
        opacity: 0;
      }
      
      ha-card.initialized {
        opacity: 1;
        transition: opacity 0.2s ease-in;
      }
      
      ha-card.expired {
        animation: celebration 0.8s ease-in-out;
      }
      
      .card-content {
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        padding: 20px;
        height: 100%;
        /* FIXED: Ensure content has proper background inheritance */
        background: inherit;
      }
      
      .header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        margin-bottom: 0;
      }
      
      .header-icon {
        flex-shrink: 0;
        margin-right: 12px;
        display: flex;
        align-items: center;
        justify-content: center;
        /* Size matches title + subtitle height */
        width: var(--header-icon-container-size, 44px);
        height: var(--header-icon-container-size, 44px);
      }
      
      .header-icon ha-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        --mdc-icon-size: var(--header-icon-size, 24px);
      }
      
      .title-section {
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 2px;
      }
      
      .title {
        font-size: var(--timeflow-title-size, 1.5rem);
        font-weight: 500;
        margin: 0;
        opacity: 0.9;
        line-height: 1.3;
        letter-spacing: -0.01em;
        color: var(--timeflow-card-text-color, inherit);
      }
      
      .subtitle {
        font-size: var(--timeflow-subtitle-size, 1rem);
        opacity: 0.65;
        margin: 0;
        font-weight: 400;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, inherit);
      }
      
      .progress-section {
        flex-shrink: 0;
        margin-left: auto;
      }
      
      .content {
        display: flex;
        align-items: flex-end;
        justify-content: flex-end;
        margin-top: auto;
        padding-top: 12px;
      }
      
      .progress-circle {
        opacity: 0.9;
      }
      
      /* ═══════════════════════════════════════════════════════════════════════
         LIST LAYOUT STYLES - Compact horizontal view
         ═══════════════════════════════════════════════════════════════════════ */
      
      .card-content-list {
        display: grid;
        grid-template-areas: "icon title countdown";
        grid-template-columns: auto 1fr auto;
        align-items: center;
        gap: 12px;
        padding: 12px 20px;
        min-height: 50px;
      }

      .card-content-list.no-list-icon {
        grid-template-areas: "title countdown";
        grid-template-columns: 1fr auto;
      }
      
      .list-icon {
        grid-area: icon;
        display: flex;
        align-items: center;
        justify-content: center;
        width: var(--list-icon-size, 44px);
        height: var(--list-icon-size, 44px);
        border-radius: var(--ha-card-border-radius, 12px);
        flex-shrink: 0;
      }
      
      .list-icon ha-icon {
        --mdc-icon-size: calc(var(--list-icon-size, 44px) * 0.55);
      }
      
      .list-title-section {
        grid-area: title;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0; /* Allow text truncation */
      }
      
      .list-title {
        font-weight: 600;
        font-size: var(--list-title-size, 16px);
        line-height: 1.2;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
        margin: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      
      .list-subtitle {
        font-size: var(--list-subtitle-size, 13px);
        font-weight: 400;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
        margin: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      
      .list-countdown {
        grid-area: countdown;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        line-height: 1;
        flex-shrink: 0;
      }
      
      .list-countdown-value {
        font-size: var(--list-countdown-size, 26px);
        font-weight: 700;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
      }
      
      .list-countdown-unit {
        font-size: 10px;
        font-weight: 700;
        opacity: 0.6;
        margin-top: 2px;
        text-transform: uppercase;
        letter-spacing: 0.5px;
      }
      
      /* ═══════════════════════════════════════════════════════════════════════
         CLASSIC COMPACT LAYOUT STYLES - Horizontal view with progress circle
         ═══════════════════════════════════════════════════════════════════════ */
      
      .card-content-compact {
        display: grid;
        grid-template-areas: "icon title progress";
        grid-template-columns: auto 1fr auto;
        align-items: center;
        gap: 12px;
        padding: 12px 20px;
        min-height: 50px;
      }

      .card-content-compact.no-compact-icon {
        grid-template-areas: "title progress";
        grid-template-columns: 1fr auto;
      }
      
      .compact-icon {
        grid-area: icon;
        display: flex;
        align-items: center;
        justify-content: center;
        width: var(--compact-icon-size, 44px);
        height: var(--compact-icon-size, 44px);
        border-radius: var(--ha-card-border-radius, 12px);
        flex-shrink: 0;
      }
      
      .compact-icon ha-icon {
        --mdc-icon-size: calc(var(--compact-icon-size, 44px) * 0.55);
      }
      
      .compact-title-section {
        grid-area: title;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0; /* Allow text truncation */
      }
      
      .compact-title {
        font-weight: 600;
        font-size: var(--compact-title-size, 16px);
        line-height: 1.2;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
        margin: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      
      .compact-subtitle {
        font-size: var(--compact-subtitle-size, 13px);
        font-weight: 400;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
        opacity: 0.7;
        margin: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      
      .compact-progress {
        grid-area: progress;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      
      .compact-progress progress-circle {
        opacity: 0.9;
      }

      /* ═══════════════════════════════════════════════════════════════════════
         GRIDY LAYOUT STYLES - Header row with dot-grid progress
         ═══════════════════════════════════════════════════════════════════════ */

      .card-content-gridy {
        display: flex;
        flex-direction: column;
        gap: 16px;
        padding: 18px 20px;
        min-height: 120px;
        box-sizing: border-box;
        background: inherit;
      }

      .gridy-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }

      .gridy-title-group {
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 0;
        flex: 1;
      }

      .gridy-title {
        margin: 0;
        font-size: var(--timeflow-title-size, 1.45rem);
        font-weight: 600;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, inherit);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .gridy-status {
        margin: 0;
        max-width: 45%;
        flex-shrink: 0;
        font-size: var(--timeflow-subtitle-size, 1rem);
        font-weight: 500;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, inherit);
        opacity: 0.8;
        text-align: right;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .gridy-progress {
        display: flex;
        align-items: center;
        justify-content: flex-start;
        width: 100%;
        box-sizing: border-box;
        overflow: hidden;
      }

      .gridy-progress progress-grid {
        opacity: 0.95;
        width: 100%;
      }

      /* ═══════════════════════════════════════════════════════════════════════
         MINIMAL SQUARE LAYOUT STYLES - Single centered unit with circle
         ═══════════════════════════════════════════════════════════════════════ */

      /* The card is content-sized: getGridOptions() asks for rows: 'auto', so the
         ring dictates the card height instead of being squeezed into a slot.
         The host attribute is reflected in updated() so this can be scoped
         without relying on :host(:has()) support. */
      :host([data-card-style="minimal-square"]) ha-card {
        border-radius: var(--timeflow-minimal-radius, 20px);
      }

      .card-content-minimal-square {
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        width: 100%;
        height: 100%;
        padding: var(--timeflow-minimal-padding, 12px);
        box-sizing: border-box;
        background: inherit;
      }

      .minimal-square-progress {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        min-height: 0;
      }

      .minimal-square-shell {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        width: var(--timeflow-minimal-shell-size, 100px);
        height: var(--timeflow-minimal-shell-size, 100px);
        flex: 0 0 auto;
        margin: 0 auto;
        max-width: 100%;
      }

      .minimal-square-center {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        pointer-events: none;
        padding: var(--timeflow-minimal-center-padding, 8px);
        box-sizing: border-box;
        overflow: hidden;
      }

      .minimal-square-value {
        margin: 0;
        max-width: 100%;
        font-size: var(--timeflow-minimal-value-size, 1.8rem);
        font-weight: 700;
        line-height: 0.95;
        white-space: nowrap;
        color: var(--timeflow-card-text-color, inherit);
      }

      .minimal-square-unit {
        margin: 4px 0 0;
        font-size: var(--timeflow-minimal-unit-size, 0.52rem);
        font-weight: 700;
        line-height: 1;
        letter-spacing: 0.14em;
        text-transform: uppercase;
        opacity: 0.8;
        color: var(--timeflow-card-text-color, inherit);
      }

      @media (max-width: 480px) {
        .card-content-gridy {
          gap: 12px;
        }

        .gridy-header {
          flex-direction: column;
          align-items: flex-start;
        }

        .gridy-status {
          max-width: 100%;
          text-align: left;
        }
      }
      
      @keyframes celebration {
        0% { transform: scale(1); }
        50% { transform: scale(1.05); }
        100% { transform: scale(1); }
      }
      
      /* ── Listy: one pill per timer ─────────────────────────────────── */
      .card-content-listy {
        display: flex;
        flex-direction: column;
        padding: 14px 12px 12px 12px;
        box-sizing: border-box;
        width: 100%;
        /* Neutral surfaces are mixed from the text colour rather than hardcoded,
           so the same rules land correctly on a light theme and a dark one. The
           flat fallbacks are for engines without color-mix. */
        --timeflow-listy-row-bg: #f4f5f8;
        --timeflow-listy-row-bg: color-mix(in srgb, currentColor 4%, transparent);
        --timeflow-listy-row-border: rgba(0, 0, 0, 0.04);
        --timeflow-listy-row-border: color-mix(in srgb, currentColor 6%, transparent);
        --timeflow-listy-chip-bg: #ffffff;
        --timeflow-listy-chip-bg: color-mix(in srgb, var(--card-background-color, #fff) 88%, currentColor 4%);
        --timeflow-listy-ring-track: rgba(0, 0, 0, 0.08);
        --timeflow-listy-ring-track: color-mix(in srgb, currentColor 12%, transparent);
        --timeflow-listy-row-text: var(--timeflow-card-text-color, var(--primary-text-color, #141416));
        /* The card's own background, for surfaces that must match whatever card
           they sit on (see the empty row). */
        --timeflow-listy-card-base: var(--timeflow-card-background-color, var(--ha-card-background, var(--card-background-color, #fff)));
      }

      .listy-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 11px;
        padding: 2px 6px;
      }

      .listy-title {
        font-size: 1.05rem;
        font-weight: 700;
        letter-spacing: -0.25px;
        line-height: 1.2;
        color: var(--timeflow-card-text-color, var(--primary-text-color));
        /* A long card title must not push the count off the edge. */
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .listy-count {
        flex-shrink: 0;
        min-width: 22px;
        height: 22px;
        padding: 0 8px;
        border-radius: 9999px;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 0.75rem;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
        /* 12px bold is not 'large text' for WCAG, so the badge needs the full
           4.5:1 - at 65% it sat near 3.5:1 on HA's light theme. */
        color: color-mix(in srgb, currentColor 80%, transparent);
        background: color-mix(in srgb, var(--timeflow-listy-card-base), currentColor 6%);
        border: 1px solid var(--timeflow-listy-row-border);
      }

      .listy-rows {
        display: flex;
        flex-direction: column;
        gap: 8px;
        width: 100%;
      }

      .listy-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        /* The chip sits 12px off every near edge, the same breathing room
           classic-compact gives its icon. At the old 11px/9px the 44px chip was
           flush with the row's padding box, which is what put its corner inside
           the row's own corner arc. */
        padding: 12px 18px 12px 12px;
        box-sizing: border-box;
        width: 100%;
        /* The same token ha-card uses, so rows are shaped by the user's theme
           rather than by a number this style invented for itself. */
        border-radius: var(--ha-card-border-radius, var(--ha-border-radius-lg, 12px));
        background: var(--timeflow-listy-row-bg);
        border: 1px solid var(--timeflow-listy-row-border);
      }

      /* The same capsule as a real row, only quieter. Every colour is the card's
         own background tinted by its own text colour, never a theme token: themes
         pair --secondary-background-color and --disabled-color with any card, so
         those landed black on a light translucent card. */
      .listy-row.is-empty {
        background: color-mix(in srgb, var(--timeflow-listy-card-base), currentColor 6%);
      }

      .listy-row.is-empty .listy-row-chip {
        background: color-mix(in srgb, var(--timeflow-listy-card-base), currentColor 12%);
      }

      .listy-row.is-empty .listy-row-subtitle {
        color: color-mix(in srgb, currentColor 65%, transparent);
      }

      .listy-row.is-empty .listy-row-chip ha-icon {
        color: color-mix(in srgb, currentColor 45%, transparent);
      }

      .listy-row.is-empty .listy-ring-track {
        stroke: color-mix(in srgb, currentColor 15%, transparent);
      }

      .listy-row-chip {
        display: flex;
        align-items: center;
        justify-content: center;
        width: var(--listy-icon-size, 40px);
        height: var(--listy-icon-size, 40px);
        /* The theme's own card radius, the same token classic-compact's icon
           and the row itself use. */
        border-radius: var(--ha-card-border-radius, 12px);
        flex-shrink: 0;
        background: var(--timeflow-listy-chip-bg);
      }

      .listy-row-chip ha-icon {
        /* Proportional to the chip, so resizing one resizes the other -
           classic-compact sizes its glyph the same way. */
        --mdc-icon-size: calc(var(--listy-icon-size, 40px) * 0.55);
        color: var(--secondary-text-color);
      }

      .listy-row-text {
        display: flex;
        flex-direction: column;
        justify-content: center;
        /* min-width:0 is what lets the ellipsis below actually engage. */
        flex: 1 1 auto;
        min-width: 0;
        margin: 0 14px;
        /* Centred between the chip and the ring. The mock inherits this from
           its host card rather than declaring it, so it has to be explicit
           here. */
        text-align: center;
      }

      .listy-row-title {
        font-size: 1.02rem;
        font-weight: 700;
        letter-spacing: -0.2px;
        line-height: 1.25;
        color: var(--timeflow-listy-row-text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .listy-row-subtitle {
        margin-top: 2px;
        font-size: 0.83rem;
        font-weight: 400;
        line-height: 1.2;
        color: var(--secondary-text-color, #6b7280);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      /* A row's own text colour tints both lines, the subtitle dimmed. Keyed on
         text_color, not background: a background alone leaves the text as it was. */
      .listy-row.has-text-color .listy-row-subtitle {
        color: var(--timeflow-listy-row-text);
        opacity: 0.7;
      }

      .listy-row.paused .listy-row-title,
      .listy-row.paused .listy-row-subtitle,
      .listy-row.paused .listy-row-chip {
        opacity: 0.55;
      }

      .listy-row-ring {
        flex-shrink: 0;
        display: block;
        /* Start the arc at twelve o'clock rather than three. */
        transform: rotate(-90deg);
      }

      .listy-ring-track {
        stroke: var(--timeflow-listy-ring-track);
      }

      .listy-ring-value {
        stroke: var(--timeflow-card-progress-color, var(--primary-color, #94809a));
        transition: stroke-dashoffset 0.3s linear;
      }

      .listy-row.paused .listy-ring-value {
        opacity: 0.45;
      }

      /* ── Listy head rows: the pill look, and timer controls ────────
         The row becomes a column: chip, text and the ring or time pill on
         top, and for a timer the card can act on, tapping the row opens the
         buttons underneath. Colours come from the same row tokens as above,
         so it follows the theme the same way. */
      .listy-row.has-head {
        flex-direction: column;
        align-items: stretch;
      }

      .listy-row.is-pill {
        padding-right: 14px;
      }

      /* The pill is shorter than the 42px ring that sets a default row's
         height; holding the head to the ring's height keeps every row in a
         list, pinned ring rows included, at the same height. */
      .listy-row.is-pill .listy-row-head {
        min-height: 42px;
      }

      .listy-row-head {
        display: flex;
        align-items: center;
        width: 100%;
        border-radius: inherit;
        outline: none;
      }

      .listy-row-head[role='button'] {
        cursor: pointer;
        user-select: none;
        -webkit-tap-highlight-color: transparent;
      }

      .listy-row-head:focus-visible {
        box-shadow: 0 0 0 2px var(--primary-color, #03a9f4);
      }

      .listy-row.is-pill .listy-row-text {
        text-align: left;
      }

      /* The eventy look draws the eventy card's own body inside the row, so
         the row gives up its padding to the body's. */
      .listy-row.is-eventy {
        padding: 0;
      }

      /* In a list, the eventy body takes the list's measurements - the same
         icon, inset, gap, text sizes and height as a default row - so the
         looks can sit side by side. Only the big number stays eventy's own. */
      .listy-row.is-eventy .card-content-list {
        box-sizing: border-box;
        width: 100%;
        padding: 12px 18px 12px 12px;
        gap: 14px;
        min-height: 66px; /* border-box: the 42px ring plus 12px above and below */
        --list-icon-size: var(--listy-icon-size, 40px);
        --list-title-size: 1.02rem;
        --list-subtitle-size: 0.83rem;
      }

      .listy-row.is-eventy .list-title {
        font-weight: 700;
      }

      .listy-row.is-eventy .listy-controls {
        margin: 0 14px 14px;
      }

      .listy-row.paused.is-eventy .card-content-list {
        opacity: 0.55;
      }

      .listy-row-pill {
        flex-shrink: 0;
        padding: 5px 13px;
        border-radius: 9999px;
        background: var(--timeflow-listy-chip-bg);
        color: var(--timeflow-listy-row-text);
        font-size: 0.95rem;
        font-weight: 700;
        letter-spacing: 0.2px;
        font-variant-numeric: tabular-nums;
      }

      /* Digits have no descenders, so centring the font's line box leaves
         them about 1px high. Trimming the box to cap height and baseline
         centres the digits themselves, at the same pill height. Browsers
         without text-box keep the plain padding above. */
      @supports (text-box: trim-both cap alphabetic) {
        .listy-row-pill {
          padding: 11px 13px;
          line-height: 1;
          text-box: trim-both cap alphabetic;
        }
      }

      .listy-row.paused .listy-row-pill {
        opacity: 0.55;
      }

      .listy-controls {
        display: grid;
        grid-auto-flow: column;
        grid-auto-columns: 1fr;
        gap: 10px;
        margin-top: 14px;
      }

      .listy-control {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 12px 6px;
        border-radius: 18px;
        border: 1px solid var(--timeflow-listy-row-border);
        background: var(--timeflow-listy-chip-bg);
        color: var(--timeflow-listy-row-text);
        font: inherit;
        font-size: 0.85rem;
        font-weight: 700;
        cursor: pointer;
        --mdc-icon-size: 22px;
      }

      .listy-control:not(.is-cancel):hover:not(:disabled) {
        background: color-mix(in srgb, var(--timeflow-listy-chip-bg), currentColor 6%);
      }

      .listy-control:focus-visible {
        outline: 2px solid var(--primary-color, #03a9f4);
        outline-offset: 2px;
      }

      .listy-control:disabled {
        opacity: 0.4;
        cursor: default;
      }

      .listy-control.is-cancel {
        color: var(--error-color, #ef4444);
        background: color-mix(in srgb, var(--error-color, #ef4444) 8%, transparent);
        border-color: color-mix(in srgb, var(--error-color, #ef4444) 18%, transparent);
      }

      /* ── Listy: what a finished row does to get noticed ────────────
         Two of the four move only the icon, two move the whole pill. A
         finished timer is the one row asking for something, so the motion is
         short and repeats rather than playing once and going quiet. */
      @keyframes listy-swing {
        0%, 100% { transform: rotate(0deg); }
        20% { transform: rotate(-13deg); }
        40% { transform: rotate(11deg); }
        60% { transform: rotate(-6deg); }
        80% { transform: rotate(4deg); }
      }

      @keyframes listy-pulse {
        0%, 100% { transform: scale(1); }
        14% { transform: scale(1.18); }
        28% { transform: scale(1); }
        42% { transform: scale(1.12); }
        70% { transform: scale(1); }
      }

      @keyframes listy-shake {
        0%, 100% { transform: translateX(0); }
        10% { transform: translateX(-2.5px); }
        20% { transform: translateX(2.5px); }
        30% { transform: translateX(-2px); }
        40% { transform: translateX(2px); }
        50% { transform: translateX(-1px); }
        60% { transform: translateX(1px); }
        70% { transform: translateX(0); }
      }

      @keyframes listy-hop {
        0%, 100% { transform: translateY(0); }
        35% { transform: translateY(-3.5px); }
        50% { transform: translateY(0); }
        65% { transform: translateY(-1.5px); }
        80% { transform: translateY(0); }
      }

      .listy-row.anim-swing .listy-row-chip ha-icon,
      .listy-row.anim-swing .list-icon ha-icon {
        display: inline-block;
        transform-origin: 50% 10%;
        animation: listy-swing 1.4s cubic-bezier(0.4, 0, 0.2, 1) infinite;
      }

      .listy-row.anim-pulse .listy-row-chip ha-icon,
      .listy-row.anim-pulse .list-icon ha-icon {
        display: inline-block;
        transform-origin: center center;
        animation: listy-pulse 1.5s cubic-bezier(0.25, 1, 0.5, 1) infinite;
      }

      .listy-row.anim-shake {
        animation: listy-shake 1.8s ease-in-out infinite;
      }

      .listy-row.anim-hop {
        animation: listy-hop 1.9s cubic-bezier(0.28, 0.84, 0.42, 1) infinite;
      }

      @media (prefers-reduced-motion: reduce) {
        .listy-ring-value {
          transition: none;
        }

        /* A row that will not move still has to read as finished: the ring is
           already full and the subtitle already says so. */
        .listy-row.anim-swing .listy-row-chip ha-icon,
        .listy-row.anim-swing .list-icon ha-icon,
        .listy-row.anim-pulse .listy-row-chip ha-icon,
        .listy-row.anim-pulse .list-icon ha-icon,
        .listy-row.anim-shake,
        .listy-row.anim-hop {
          animation: none;
        }
      }

      /* Dark mode support */
      @media (prefers-color-scheme: dark) {
        ha-card {
          box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
        }
      }
    `;
  }

  constructor() {
    super();
    // Initialize with proper stub config
    const stubConfig = TimeFlowCard.getStubConfig();
    this.config = stubConfig;
    this._resolvedConfig = stubConfig;
  }

  // Provide default configuration stub 
  static getStubConfig(): CardConfig {
    return {
      type: 'custom:timeflow-card',
      mode: 'count_down',
      target_date: '2026-12-31T23:59:59',
      creation_date: '2025-12-31T23:59:59',
      timer_entity: '',
      title: 'New Year Countdown',
      show_years: false,
      show_weeks: false,
      show_days: true,
      show_hours: true,
      show_minutes: true,
      show_seconds: true,
      progress_color: '',
      background_color: "",
      stroke_width: 15,
      icon_size: 100,
      invert_progress: false,
      expired_animation: false,
      expired_text: '',
    };
  }

  setConfig(config: CardConfig): void {
    try {
      // Validate the config with new enhanced validation
      const validationResult = ConfigValidator.validateConfig(config);
      this._validationResult = validationResult;

      // Determine if we should proceed with the configuration
      if (validationResult.hasCriticalErrors) {
        // Use safe config if available, otherwise use stub config
        this.config = validationResult.safeConfig || TimeFlowCard.getStubConfig();
        this._resolvedConfig = { ...this.config };
      } else if (validationResult.hasWarnings) {
        // Configuration has warnings - don't proceed with normal flow
        this.config = { ...config };
        this._resolvedConfig = { ...config };
        this._initialized = true; // Set as initialized to show the warning
        this.requestUpdate();
        return; // Don't proceed with countdown updates
      } else {
        // Configuration is valid
        this.config = { ...config };
        this._resolvedConfig = { ...config };
      }

      this._initialized = false; // Reset initialization flag
      this.templateService.clearTemplateCache();
      this.styleManager.clearCache();

      // Trigger immediate update after config change
      this._updateCountdownAndRender().then(() => {
        this._initialized = true;
        this.requestUpdate();
      });
    } catch (err) {
      // Handle unexpected validation errors

      // Create a validation result for unexpected errors
      this._validationResult = {
        isValid: false,
        errors: [{
          field: 'config',
          message: (err as Error).message || 'Unexpected configuration error',
          severity: 'critical',
          suggestion: 'Check console for details and verify your configuration syntax.',
          value: config
        }],
        hasCriticalErrors: true,
        hasWarnings: false,
        safeConfig: TimeFlowCard.getStubConfig()
      };

      this.config = TimeFlowCard.getStubConfig();
      this._resolvedConfig = { ...this.config };
      this._initialized = true; // Make sure we're initialized to render the error

      // Force update to show error message
      this.requestUpdate();
    }
  }

  // Lit lifecycle: Called when component is first updated after initial render
  firstUpdated(): void {
    // Set up template service with card reference
    this.templateService.card = this;

    // FIXED: Initialize immediately on first update
    this._updateCountdownAndRender().then(() => {
      this._initialized = true;
      this.requestUpdate();
      this._startCountdownUpdates();
    });
  }

  // Connect template subscriptions when card is added to DOM
  connectedCallback(): void {
    super.connectedCallback();
    // Connect template service for WebSocket subscriptions
    this.templateService.connect();
    TimerListService.listen(this._onTimerListChange);
    if (this._initialized) {
      this._startCountdownUpdates();
    }
    if (this.hasUpdated) this._syncSnow();
  }

  // Cleanup on disconnect - unsubscribe from all WebSocket connections
  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._stopCountdownUpdates();
    // Disconnect template service - saves cache and unsubscribes
    this.templateService.disconnect();
    TimerListService.unlisten(this._onTimerListChange);
    this._snow?.stop();
    this._snow = null;
  }

  /**
   * snow: true lays the snow canvas over whichever ha-card the style drew.
   * It follows the card: a style change draws a new ha-card, so the old snow
   * stops and new snow starts on the new one.
   */
  private _snow: Snowfall | null = null;
  private _syncSnow(): void {
    const card = this.config?.snow ? this.renderRoot.querySelector<HTMLElement>('ha-card') : null;
    if (this._snow && this._snow.host !== card) {
      this._snow.stop();
      this._snow = null;
    }
    if (card && !this._snow) this._snow = new Snowfall(card);
  }

  updated(changedProperties: Map<string | number | symbol, unknown>): void {
    this._syncSnow();
    if (changedProperties.has('config')) {
      // Reflect the active style onto the host so layout CSS (e.g. filling the
      // full grid-slot height for minimal-square) can target it reliably without
      // depending on :host(:has()) support.
      this.setAttribute('data-card-style', this.config?.style || 'classic');
    }
    if (changedProperties.has('hass') || changedProperties.has('config')) {
      // Initialize/update localization based on Home Assistant language setting
      if (this.hass) {
        this._localize = setupLocalize(this.hass);
      }

      // Note: With WebSocket subscriptions, templates auto-update when dependencies change.
      // No manual cache clearing needed - the subscriptions handle freshness automatically.
      this._updateCountdownAndRender();
    }
  }

  /**
   * Starts ticking the countdown every second
   */
  _startCountdownUpdates(): void {
    this._scheduler.start();
  }

  _stopCountdownUpdates(): void {
    this._scheduler.stop();
  }

  /**
   * Describes what the next wake has to respect.
   *
   * Going idle is deliberately narrow: only a finished count_down with no
   * repeating cycle. count_up never finishes and a cycle restarts, so neither
   * may be stopped on _expired. Anything that would revive a stopped card - a
   * config change, a watched entity moving, a template result - runs a pass,
   * and every pass reschedules.
   */
  private _buildWakePlan(): WakePlan {
    const config = this._resolvedConfig || {};
    const mode = config.mode || 'count_down';
    const repeats = !!config.count_up_cycle;

    // A list is driven by whichever row expires first, not by the countdown the
    // rest of the card is built around. Waking on the leading timer alone would
    // let a ten-second row tick at a five-minute row's cadence when the sort put
    // a finished timer on top.
    if (config.style === 'listy') {
      // Discovered timers and pinned rows alike: whichever reaches zero first.
      let soonestMs = this._listEntryDeadlineMs ?? Number.POSITIVE_INFINITY;
      for (const timer of this._listTimers) {
        if (timer.isActive && timer.remaining > 0 && timer.remaining * 1000 < soonestMs) {
          soonestMs = timer.remaining * 1000;
        }
      }
      const hasRunning = Number.isFinite(soonestMs);
      return {
        // Rows that are all finished or paused have nothing left to count, but
        // the card must stay awake to notice a new timer starting on a device it
        // is already watching.
        idle: false,
        maxIntervalMs: IDLE_WAKE_CAP_MS,
        deadlineMs: hasRunning ? soonestMs : null,
      };
    }

    const idle = this._expired && mode === 'count_down' && !repeats;

    // The countdown reaching zero is the one instant a backed-off card must not
    // sleep through; it is how an Alexa timer showing only minutes still flips
    // to complete on time.
    const remaining = this._countdown?.total ?? 0;
    const deadlineMs = mode !== 'count_up' && remaining > 0 ? remaining : null;

    return { idle, maxIntervalMs: IDLE_WAKE_CAP_MS, deadlineMs };
  }

  /**
   * Recomputes the set of entities this card reacts to, from what the last pass
   * actually read: the timer entities the countdown consulted, any entity id
   * used directly as a config value, and the dependency list Home Assistant
   * returns alongside each rendered template.
   */
  private _refreshWatchedEntities(): void {
    const fromTemplates = this.templateService.getEntityDependencies();
    const watched = new Set<string>(fromTemplates.entities);
    this.countdownService.getWatchedEntities().forEach((id) => watched.add(id));

    this._watchedEntities = Array.from(watched);
    this._watchAllEntities = fromTemplates.watchAll;
  }

  /**
   * True when something outside the entity states changed in a way that affects
   * rendering. Mirrors the non-entity half of Home Assistant's own
   * hasConfigChanged: locale in particular matters, because updated() rebuilds
   * the localiser from hass and a card would otherwise never notice a language
   * change.
   */
  private _hassContextChanged(oldHass: any, newHass: any): boolean {
    return (
      oldHass.connected !== newHass.connected ||
      oldHass.themes !== newHass.themes ||
      oldHass.locale !== newHass.locale ||
      oldHass.localize !== newHass.localize ||
      oldHass.formatEntityState !== newHass.formatEntityState ||
      oldHass.config?.state !== newHass.config?.state
    );
  }

  /**
   * Home Assistant assigns hass to every card on every state change anywhere in
   * the system. Without this guard each of those triggered a full recompute and
   * repaint, regardless of whether the card had any interest in the entity that
   * moved.
   *
   * The watch set comes from what the previous pass read rather than from the
   * config, which is what lets it cover auto-discovery and templates - neither
   * of which names its entities in YAML. A timer starting on a device the card
   * has never seen is picked up by the next scheduled wake instead.
   */
  /**
   * hide_when_inactive leaves the element in the DOM and hides it with the
   * native `hidden` attribute, which :host([hidden]) turns into display:none.
   * Done here rather than in the countdown pass so flipping into edit mode
   * brings the card straight back instead of waiting for the next tick.
   */
  protected willUpdate(): void {
    this.hidden = this._hidden && !this.editMode;
  }

  protected shouldUpdate(changedProperties: Map<string | number | symbol, unknown>): boolean {
    // Any internal state change is ours and always renders.
    for (const key of changedProperties.keys()) {
      if (key !== 'hass') {
        return true;
      }
    }

    if (!changedProperties.has('hass') || !this._initialized) {
      return true;
    }

    const oldHass = changedProperties.get('hass') as any;
    const newHass = this.hass as any;
    if (!oldHass || !newHass) {
      return true;
    }

    if (this._hassContextChanged(oldHass, newHass)) {
      return true;
    }

    // A template that listens to a whole domain, or to everything, cannot be
    // narrowed down; react to any change rather than risk going stale.
    if (this._watchAllEntities) {
      return true;
    }

    for (const entityId of this._watchedEntities) {
      if (oldHass.states?.[entityId] !== newHass.states?.[entityId]) {
        return true;
      }
    }

    return false;
  }

  /**
   * Asks for a full recompute, not just a repaint.
   *
   * Lit's requestUpdate() only re-renders from whatever _resolvedConfig already
   * holds. Template results arrive outside the hass/config change path, so a
   * bare repaint would draw the previous values; the resolution step lives in
   * _updateCountdownAndRender() and has to be re-run. Coalesced onto a microtask
   * so a burst of subscription callbacks costs one pass rather than one each.
   */
  requestRecompute(): void {
    if (this._recomputePending) {
      return;
    }
    this._recomputePending = true;
    Promise.resolve().then(() => {
      this._recomputePending = false;
      if (this._validationResult?.hasCriticalErrors) {
        return;
      }
      this._updateCountdownAndRender();
    });
  }

  /**
   * Resolves templates and updates countdown data, then requests re-render
   */
  // The pass in flight, if any, and whether another was asked for meanwhile.
  private _pass: Promise<void> | null = null;
  private _passQueued = false;

  /**
   * Runs one update pass at a time. Callers (scheduler wake, every hass change,
   * template results, setConfig) do not await each other, and a pass awaits
   * template renders mid-way - two could interleave on the shared
   * CountdownService instances, handing one pinned row another's progress and
   * clearing the watch set under a pass still using it. Calls made during a
   * pass collapse into a single re-run, and every caller's promise settles once
   * the pass reflecting its call has finished.
   */
  _updateCountdownAndRender(): Promise<void> {
    if (this._pass) {
      this._passQueued = true;
      return this._pass;
    }
    this._pass = (async () => {
      try {
        do {
          this._passQueued = false;
          await this._runPass();
        } while (this._passQueued);
      } finally {
        this._pass = null;
      }
    })();
    return this._pass;
  }

  private async _runPass(): Promise<void> {
    // If we have critical configuration errors, skip updates
    if (this._validationResult?.hasCriticalErrors) return;

    this.templateService.beginPass();

    // Clone config for resolution
    const config = this.config;
    const resolvedConfig = { ...config };

    const countdownsTemplate = config.countdowns_template;
    if (config.style === 'listy'
      && typeof countdownsTemplate === 'string'
      && countdownsTemplate.trim().length > 0) {
      let generatedEntries: ListEntryConfig[] = [];
      try {
        // The Home Assistant subscription supplies both rendered JSON and its
        // entity dependency list; do not evaluate Jinja in the browser.
        generatedEntries = parseCountdownTemplate(
          await this.templateService.evaluateTemplate(countdownsTemplate, this.hass)
        );
      } catch {
        console.warn('[TimeFlow] Could not evaluate countdowns_template.');
      }

      // A config may change while the template subscription is resolving. Its
      // queued pass owns the result; never publish entries from this snapshot.
      if (this.config !== config) return;

      const combinedEntries = combineCountdownEntries(config.countdowns, generatedEntries);
      resolvedConfig.countdowns = countdownEntriesEqual(this._resolvedConfig.countdowns, combinedEntries)
        ? this._resolvedConfig.countdowns
        : combinedEntries;
    }

    // List of config keys that can be templates
    const templateKeys = [
      'target_date',
      'creation_date',
      'count_up_goal_date',
      'count_up_cycle',
      'timer_entity',
      'title',
      'subtitle',
      'text_color',
      'background_color',
      'progress_color',
      'expired_text',
      'header_icon',
      'header_icon_color',
      'header_icon_background',
      'alexa_color',
      'alexa_background',
      'alexa_ring',
      'alexa_text',
      'alexa_pill',
      'google_color',
      'google_background',
      'google_ring',
      'google_text',
      'google_pill',
      'voice_color',
      'voice_background',
      'voice_ring',
      'voice_text',
      'voice_pill',
      'timer_color',
      'timer_background',
      'timer_ring',
      'timer_text',
      'timer_pill'
    ] as const;

    // Resolve templates AND entity IDs where applicable.
    // Plain strings and entity ids resolve synchronously; only real templates
    // need to be awaited, and those are awaited together rather than one at a
    // time, so a pass costs one hop instead of one per config key.
    // EXCEPTION: timer_entity should NOT be resolved unless it is a template -
    // it must remain an entity ID for TimerEntityService to look up directly.
    const pendingTemplates: Array<Promise<void>> = [];
    for (const key of templateKeys) {
      const value = resolvedConfig[key];
      if (typeof value !== 'string') {
        continue;
      }

      if (this.templateService.isTemplate(value)) {
        pendingTemplates.push(
          this.templateService.resolveValue(value).then((resolved) => {
            resolvedConfig[key] = resolved || undefined;
          })
        );
      } else if (key !== 'timer_entity' && !(key === 'expired_text' && value === '' && config.timer_entity)) {
        resolvedConfig[key] = this.templateService.resolveStaticValue(value) || undefined;
      }
    }
    if (pendingTemplates.length > 0) {
      await Promise.all(pendingTemplates);
    }
    if (this.config !== config) return;

    // Publish the config only when something in it actually moved. It is a fresh
    // object literal every pass and Lit compares by identity, so assigning it
    // unconditionally guaranteed a repaint per tick. Done here rather than at
    // the end of the pass so everything downstream reads the current values.
    if (this._configValuesDiffer(this._resolvedConfig, resolvedConfig)) {
      this._resolvedConfig = resolvedConfig;
    }

    // One timer lookup serves both calls below; without this each of them
    // re-parses the timer attributes and re-walks hass.states.
    this.countdownService.beginPass();

    // Calculate countdown data
    await this.countdownService.updateCountdown(resolvedConfig, this.hass);

    // Update countdown state
    this._countdown = { ...this.countdownService.getTimeRemaining() };
    this._expired = this.countdownService.isExpired();
    this._hidden = resolvedConfig.hide_when_inactive === true
      && await this.countdownService.isInactive(resolvedConfig);

    // Calculate progress (0-100). Rounded to what the eye can resolve: a ring is
    // a few hundred pixels around, so anything finer redraws for nothing. On a
    // year-long countdown the raw float changes every tick and this does not.
    const progress = await this.countdownService.calculateProgress(resolvedConfig, this.hass);
    this._progress = Math.round(progress * 100) / 100;
    this._totalDurationMs = this.countdownService.getTotalDurationMs();

    // The list style needs every timer, not just the one the countdown picked.
    // Done inside the same pass so it shares the discovery walk's watch set and
    // lands before the signature is taken.
    if (resolvedConfig.style === 'listy') {
      await this._buildListRows(resolvedConfig);
      // A list has no target date of its own; it is idle when nothing in it is.
      this._hidden = resolvedConfig.hide_when_inactive === true && listyIsIdle(this._listRows);
    } else if (this._listRows.length > 0) {
      this._listRows = [];
      this._listTimers = [];
    }

    if (this.config !== config) return;
    await this.templateService.reconcileTemplates();

    const signature = this._computeDisplaySignature();
    const displayChanged = signature !== this._displaySignature;
    if (displayChanged) {
      this._displaySignature = signature;
    }

    this._refreshWatchedEntities();
    this._scheduler.noteDisplayChanged(displayChanged);
    this._scheduler.schedule();
  }

  /**
   * Shallow value comparison over the union of both key sets. Nested values
   * (grid_options, tap_action) are copied by reference from this.config, which
   * only changes in setConfig, so reference equality is the right test for them.
   */
  private _configValuesDiffer(a: CardConfig, b: CardConfig): boolean {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const key of keys) {
      if ((a as any)?.[key] !== (b as any)?.[key]) {
        return true;
      }
    }
    return false;
  }

  /**
   * Everything the card puts on screen that is derived from the clock, flattened
   * into one string. The timer lookup behind these calls is memoised for the
   * pass, so asking for them here costs almost nothing and saves a repaint
   * whenever the answer has not changed.
   */
  private _computeDisplaySignature(): string {
    const compact = this._resolvedConfig.compact_format !== false;
    const main = this.countdownService.getMainDisplay(this._resolvedConfig, this.hass);
    const subtitle = this.countdownService.getSubtitle(
      this._resolvedConfig,
      this.hass,
      this._localize || undefined,
      compact
    );
    if (this._resolvedConfig.style === 'listy') {
      // The single-timer main/subtitle say nothing about the other rows, so the
      // list has to describe itself or the card would stop repainting as soon
      // as the leading timer's display held still.
      return `listy\u0000${this._getTitleText()}\u0000${this._computeListSignature(compact)}`;
    }

    return `${this._getTitleText()}\u0000${main.value}\u0000${main.label}\u0000${subtitle}`;
  }

  /**
   * One line per row, carrying exactly what the row draws. Progress is rounded
   * to whole percent because a ring 42px across cannot show finer than that.
   */
  private _computeListSignature(_compact: boolean): string {
    // The pill shows seconds, so in that look the remaining time is part of
    // what is drawn. Otherwise it is not, and leaving it out keeps a list that
    // hides seconds from repainting every second.
    const pills = this._resolvedConfig.countdown_style === 'pill';
    return this._listRows
      .map((row) => [
        row.key, row.kind, row.title, row.subtitle, Math.round(row.progress), row.state, row.icon,
        row.iconColor, row.iconBackground, row.background, row.textColor, row.ringColor,
        pills ? row.remaining : '', row.primaryValue, row.primaryUnit,
        row.controls ? `${row.controls.pause}${row.controls.cancel}${row.controls.adjust}` : '',
      ].join('\u0001'))
      .join('\u0002');
  }

  /**
   * Assembles the 'listy' rows for this pass.
   *
   * Two sources, in the order they are drawn: live timers from auto-discovery
   * or an explicit timer_entity, then whatever the user pinned through
   * `countdowns`. A card with neither is simply empty; a card with only
   * `countdowns` is a list of dates and never touches discovery.
   */
  private async _buildListRows(config: CardConfig): Promise<void> {
    const timers = this.countdownService.listAllTimers(config, this.hass);
    this._listTimers = timers;

    const rows: ListRow[] = this._buildTimerRows(config, timers);
    rows.push(...(await this._buildEntryRows(config)));

    this._listRows = rows;
  }

  /**
   * Timer rows. The subtitle comes from the same TimerEntityService call the
   * single-timer styles use, so the wording and its translations are shared
   * rather than reinvented per style.
   */
  private _buildTimerRows(config: CardConfig, timers: TimerData[]): ListRow[] {
    const compact = config.compact_format !== false;
    const showSeconds = config.show_seconds !== false;

    // With one device in the list its name adds nothing to every row, and the
    // integration reads better. With several, the device is the only thing
    // telling two "Alexa Timer" rows apart, so it becomes the title.
    const devices = new Set(timers.map((t) => t.deviceName).filter(Boolean));
    const useDeviceTitle = devices.size > 1;

    return timers.map((timer, index) => {
      const kind: ListRowKind = timer.isAlexaTimer
        ? 'alexa'
        : (timer.isGoogleTimer ? 'google' : (timer.isVoiceSatelliteTimer ? 'voice' : 'timer'));
      const brand = kind === 'alexa'
        ? 'Alexa Timer'
        : (kind === 'google'
            ? 'Google Home'
            : (kind === 'voice' ? (timer.deviceName || 'Voice Satellite') : (timer.deviceName || 'Timer')));

      const palette = this._listRowPalette(kind, config);

      // A timer someone named is called that. "Alexa Timer" is the fallback for
      // the unnamed ones, not the headline for every row.
      const label = (timer.userDefinedLabel || '').trim();
      const title = label || ((useDeviceTitle && timer.deviceName) ? timer.deviceName : brand);

      // Once the name is the title, the stock subtitle would say it twice -
      // "1m remaining on Pizza timer" under a row already headed "Pizza".
      let subtitle = label
        ? this._timerRowStatus(timer, showSeconds, compact, useDeviceTitle)
        : TimerEntityService.getTimerSubtitle(
            timer,
            showSeconds,
            this._localize || undefined,
            compact
          );

      // The pill already shows the time, so the second line says where the
      // timer is, and whether it is paused.
      if (config.countdown_style === 'pill') {
        const paused = timer.isPaused ? (this._localize ? this._localize('timer.paused') : 'Paused') : '';
        const device = timer.deviceName && timer.deviceName !== title ? timer.deviceName : '';
        subtitle = [paused, device].filter(Boolean).join(' · ') || subtitle;
      }

      // The big number the eventy look shows, by the same rules as the card.
      const primary = primaryDisplayUnit(
        { years: 0, months: 0, weeks: 0, ...parseSecondsToUnits(timer.remaining), total: timer.remaining * 1000 },
        config
      );

      return {
        key: timer.timerId ?? timer.entityId ?? `timer-${index}`,
        kind,
        title,
        subtitle,
        remaining: timer.remaining,
        primaryValue: primary.value,
        primaryUnit: getLocalizedEventyLabel(primary.unit, primary.value, this._localize || undefined),
        controls: this._timerRowControls(timer),
        progress: Math.min(100, Math.max(0, timer.progress)),
        state: timer.finished ? 'finished' : (timer.isPaused ? 'paused' : 'running'),
        icon: palette.icon,
        iconColor: palette.iconColor,
        iconBackground: palette.iconBackground,
        ringColor: palette.ringColor,
        textColor: palette.textColor,
        background: palette.background,
      };
    });
  }

  /**
   * Resolves an entry's templates before its row is built.
   *
   * The card's own pass walks templateKeys over the top-level config only, so
   * nothing inside `countdowns` was ever resolved - a template in an entry's
   * title or colour rendered literally. Only its dates worked, and only because
   * CountdownService resolves those itself on the way past.
   */
  private async _resolveEntryTemplates(entry: ListEntryConfig): Promise<CardConfig> {
    const resolved = { ...entry } as CardConfig;
    const pending: Array<Promise<void>> = [];

    for (const key of ENTRY_TEMPLATE_KEYS) {
      const value = resolved[key];
      if (typeof value !== 'string') continue;

      if (this.templateService.isTemplate(value)) {
        pending.push(
          this.templateService.resolveValue(value).then((result: string | undefined) => {
            resolved[key] = result || undefined;
          })
        );
      } else if (key !== 'timer_entity') {
        // Same exception the card makes: an entity id here is the entity, not
        // a value to read the state of.
        resolved[key] = this.templateService.resolveStaticValue(value) || undefined;
      }
    }

    if (pending.length > 0) await Promise.all(pending);
    return resolved;
  }

  /**
   * The label-free half of a timer row's subtitle, for rows whose title already
   * carries the name. The device is appended only when the list spans more than
   * one, since that is the one thing the title then no longer says.
   */
  private _timerRowStatus(
    timer: TimerData,
    showSeconds: boolean,
    compact: boolean,
    multiDevice: boolean
  ): string {
    const t = this._localize;
    const time = TimerEntityService.formatRemainingTime(
      timer.remaining,
      showSeconds,
      this._localize || undefined,
      compact
    );

    let status: string;
    if (timer.finished) {
      status = t ? t('timer.complete') : 'Timer complete';
    } else if (timer.isPaused) {
      status = t ? t('timer.paused_without_label', { time }) : `Timer paused - ${time} left`;
    } else {
      status = t ? t('timer.remaining', { time }) : `${time} remaining`;
    }

    return multiDevice && timer.deviceName ? `${status} · ${timer.deviceName}` : status;
  }

  /**
   * What a timer row's buttons may do, or nothing for a timer the card cannot
   * act on. Only timer lists qualify, and only for the actions the list says
   * it supports.
   */
  private _timerRowControls(timer: TimerData): ListRowControls | undefined {
    if (!timer.entityId || !timer.timerId || !TimerListService.isTimerList(timer.entityId)) {
      return undefined;
    }
    const features = Number(this.hass?.states?.[timer.entityId]?.attributes?.supported_features) || 0;
    const controls: ListRowControls = {
      entityId: timer.entityId,
      timerId: timer.timerId,
      pause: (features & TIMER_LIST_FEATURE.PAUSE) !== 0,
      cancel: (features & TIMER_LIST_FEATURE.CANCEL) !== 0,
      adjust: (features & TIMER_LIST_FEATURE.ADD_TIME) !== 0,
    };
    return controls.pause || controls.cancel || controls.adjust ? controls : undefined;
  }

  /**
   * Rows for the countdowns pinned through `countdowns`.
   *
   * Each entry is evaluated by its own CountdownService rather than the card's:
   * the card's instance carries the state the rest of the styles render from,
   * and running someone else's target_date through it would overwrite that.
   */
  private async _buildEntryRows(config: CardConfig): Promise<ListRow[]> {
    const entries = Array.isArray(config.countdowns) ? config.countdowns : [];
    this._listEntryDeadlineMs = null;
    if (entries.length === 0) return [];
    let soonestMs = Number.POSITIVE_INFINITY;

    const compact = config.compact_format !== false;
    const rows: ListRow[] = [];

    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (!entry || typeof entry !== 'object') continue;

      const entryConfig = await this._resolveEntryTemplates(entry);
      const service = this._entryCountdown;
      service.beginPass();

      let subtitle = '';
      let progress = 0;
      let expired = false;
      let remainingMs = 0;
      let primary = { value: 0, unit: 'second' as Parameters<typeof getLocalizedEventyLabel>[0] };

      try {
        await service.updateCountdown(entryConfig, this.hass);
        expired = service.isExpired();
        remainingMs = service.getTimeRemaining().total;
        primary = service.getPrimaryDisplayUnit(entryConfig);
        progress = await service.calculateProgress(entryConfig, this.hass);
        subtitle = entryConfig.subtitle || service.getSubtitle(
          entryConfig,
          this.hass,
          this._localize || undefined,
          compact
        );
      } catch (err) {
        // A bad target_date on one entry must not take the whole list down.
        subtitle = entryConfig.subtitle || '';
      }

      if (expired && entryConfig.expired_text) {
        subtitle = entryConfig.expired_text;
      }

      // Whatever the entry read is part of what this card reacts to.
      service.getWatchedEntities().forEach((id) => this.countdownService.noteWatchedEntity(id));

      // A row following a timer entity should look like the timer rows above
      // it, not like a date countdown: the same chip, and its own paused and
      // finished states rather than only "expired".
      const timerEntity = typeof entryConfig.timer_entity === 'string' ? entryConfig.timer_entity.trim() : '';
      const timerData = timerEntity && this.hass
        ? TimerEntityService.getTimerData(timerEntity, this.hass)
        : null;

      const kind: ListRowKind = timerEntity
        ? (TimerEntityService.isAlexaTimer(timerEntity, this.hass)
            ? 'alexa'
            : TimerEntityService.isGoogleTimer(timerEntity) ? 'google' : 'timer')
        : 'event';

      // Anything the entry sets itself still wins over the kind's defaults.
      const base = this._listRowPalette(kind, config, entryConfig);
      const icon = entryConfig.header_icon || base.icon;
      const iconColor = entryConfig.header_icon_color || base.iconColor;
      const iconBackground = entryConfig.header_icon_background || base.iconBackground;
      const ringColor = entryConfig.progress_color || base.ringColor;

      const state: ListRow['state'] = timerData
        ? (timerData.finished ? 'finished' : (timerData.isPaused ? 'paused' : 'running'))
        : (expired ? 'finished' : 'running');

      // Only something actually counting down has a zero to wake for: a paused
      // timer's remaining time is frozen, and a count-up never arrives.
      const counting = timerData
        ? timerData.isActive && !timerData.finished
        : !expired && entryConfig.mode !== 'count_up';
      if (counting && remainingMs > 0 && remainingMs < soonestMs) soonestMs = remainingMs;

      const fallbackTitle = timerEntity && this.hass
        ? TimerEntityService.getTimerTitle(timerEntity, this.hass)
        : 'Countdown';

      rows.push({
        key: `entry-${index}`,
        kind,
        title: entryConfig.title || fallbackTitle,
        subtitle,
        primaryValue: primary.value,
        primaryUnit: getLocalizedEventyLabel(primary.unit, primary.value, this._localize || undefined),
        progress: Math.min(100, Math.max(0, progress)),
        state,
        icon,
        iconColor,
        iconBackground,
        background: entryConfig.background_color || base.background,
        textColor: entryConfig.text_color || base.textColor,
        ringColor,
      });
    }

    this._listEntryDeadlineMs = Number.isFinite(soonestMs) ? soonestMs : null;
    return rows;
  }

  /**
   * Icon and tint for a row kind. The Alexa and Google chips keep their brand
   * colours in every theme - they read as logos, and a tint that follows the
   * theme would make them look like a rendering bug rather than a brand.
   *
   * Icons default to mdi: so the card works on a stock install. Users running
   * one of the community icon packs can point alexa_icon / google_icon at
   * something better (phu:alexa-logo, m3of:android-google-home).
   */
  private _listRowPalette(
    kind: ListRowKind,
    config: CardConfig,
    entry?: ListEntryConfig
  ): { icon: string; iconColor: string; iconBackground: string; ringColor: string; textColor?: string; background?: string } {
    const accent = config.progress_color;

    // The brand tints are defaults, not fixtures. Colour and background move
    // together on purpose: setting a glyph colour alone leaves it on the stock
    // pastel chip, which is what made the old alexa_color half a control.
    if (kind === 'alexa') {
      return {
        icon: config.alexa_icon || 'mdi:amazon-alexa',
        iconColor: config.alexa_color || '#009bbd',
        iconBackground: config.alexa_background || '#dff3f7',
        ringColor: config.alexa_ring || accent || '#94809a',
        textColor: config.alexa_text,
        background: config.alexa_pill,
      };
    }

    if (kind === 'google') {
      return {
        icon: config.google_icon || 'mdi:google-home',
        iconColor: config.google_color || '#34a853',
        iconBackground: config.google_background || '#fef3c7',
        ringColor: config.google_ring || accent || '#b2d4bd',
        textColor: config.google_text,
        background: config.google_pill,
      };
    }

    if (kind === 'voice') {
      return {
        icon: config.voice_icon || 'mdi:account-voice',
        iconColor: config.voice_color || '#03a9f4',
        iconBackground: config.voice_background || '#e1f5fe',
        ringColor: config.voice_ring || accent || '#94809a',
        textColor: config.voice_text,
        background: config.voice_pill,
      };
    }

    if (kind === 'event') {
      return {
        icon: entry?.header_icon || config.header_icon || 'mdi:calendar-clock',
        iconColor: entry?.header_icon_color || 'var(--primary-color, #475569)',
        iconBackground: entry?.header_icon_background || 'var(--timeflow-listy-chip-bg)',
        ringColor: entry?.progress_color || accent || 'var(--primary-color, #94809a)',
      };
    }

    // Home Assistant's own timer helpers. Unlike Alexa and Google these carry
    // no brand, so the defaults are theme tokens rather than fixed tints.
    return {
      icon: config.timer_icon || 'mdi:timer-outline',
      iconColor: config.timer_color || 'var(--secondary-text-color, #475569)',
      iconBackground: config.timer_background || 'var(--timeflow-listy-chip-bg)',
      ringColor: config.timer_ring || accent || 'var(--primary-color, #94809a)',
      textColor: config.timer_text,
      background: config.timer_pill,
    };
  }

  render(): TemplateResult {
    // hide_when_inactive: rendering nothing leaves no ha-card, so the view
    // closes the gap instead of showing an empty slot. The card stays in the
    // dashboard's YAML and comes back on its own when the date arrives, and
    // edit mode always draws it so it can still be selected and changed.
    if (this._hidden && !this.editMode) {
      return html``;
    }

    // Handle validation errors and configuration issues
    if (this._validationResult && !this._validationResult.isValid) {
      // Show error display for any validation issues (critical errors or warnings)
      return html`
        <error-display
          .errors="${this._validationResult.errors}"
          .title="${this._validationResult.hasCriticalErrors ? 'Configuration Error' : 'Configuration Issues'}"
        ></error-display>
      `;
    }

    // Choose style based on config
    const style = this._resolvedConfig.style || 'classic';
    
    if (style === 'eventy') {
      return this._renderEventyCard();
    }
    
    if (style === 'classic-compact') {
      return this._renderClassicCompactCard();
    }

    if (style === 'gridy') {
      return this._renderGridyCard();
    }

    if (style === 'minimal-square') {
      return this._renderMinimalSquareCard();
    }

    if (style === 'listy') {
      return this._renderListyCard();
    }
    
    // Classic: circle progress style
    return this._renderCard();
  }

  /**
   * Renders the Listy style - one pill per timer.
   *
   * Every other style answers "what is the one timer on this device doing".
   * This one answers "what is running right now", across as many Alexa and
   * Google devices as auto-discovery turns up, plus any countdowns pinned
   * through `countdowns`.
   */
  private _renderListyCard(): TemplateResult {
    const {
      progress_color,
      text_color,
      width,
      height,
      aspect_ratio
    } = this._resolvedConfig;

    const { cardBackground, textColor } = this._getCardColors();
    const dimensionStyles = this.styleManager.generateCardDimensionStyles(width, height, aspect_ratio);

    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(textColor ? [`color: ${textColor}`, `--timeflow-card-text-color: ${textColor}`] : []),
      ...(progress_color || text_color ? [`--timeflow-card-progress-color: ${progress_color || text_color}`] : []),
      ...dimensionStyles
    ].join('; ');

    // Never the expired pulse: on a list the card-level expired state is
    // whichever single timer the countdown service picked, and each row already
    // shows its own completion.
    const cardClasses = this._getCardClasses(false);
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();
    const rows = this._listRows;

    return html`
      <ha-card
        class="${cardClasses}"
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content-listy">
          <div class="listy-header">
            <span class="listy-title">${this._getTitleText()}</span>
            ${this._resolvedConfig.show_count === false ? nothing : html`
              <span
                class="listy-count ${rows.length === 0 ? 'is-empty' : ''}"
                aria-label="${rows.length} ${rows.length === 1 ? 'row' : 'rows'}"
              >${rows.length}</span>
            `}
          </div>

          ${rows.length === 0
            ? this._renderListyEmpty()
            : html`
              <div class="listy-rows">
                ${repeat(rows, (row) => row.key, (row) => this._renderListyRow(row))}
              </div>
            `}
        </div>
      </ha-card>
    `;
  }

  /**
   * One pill. Keyed by row id at the call site, so a timer finishing in the
   * middle of the list does not make every row below it jump to a new element
   * and replay its transitions.
   */
  /**
   * The animation class a finished row wears, or nothing.
   *
   * Only finished rows animate: a running row already moves - its ring fills
   * every second - and a paused one is deliberately still.
   */
  private _expiredRowAnimation(row: ListRow): string {
    const choice = this._resolvedConfig.expired_row_animation;
    if (row.state !== 'finished' || !choice || choice === 'none') return '';
    return `anim-${choice}`;
  }

  private _renderListyRow(row: ListRow): TemplateResult {
    const look = listyRowLook(this._resolvedConfig.countdown_style, row.remaining !== undefined);
    const controls = this._resolvedConfig.timer_controls ? row.controls : undefined;
    if (look !== 'ring' || controls) {
      return this._renderListyHeadRow(row, look, controls);
    }

    const rowStyles = [
      ...(row.background ? [`background: ${row.background}`] : []),
      ...(row.textColor ? [`--timeflow-listy-row-text: ${row.textColor}`] : []),
    ].join('; ');

    return html`
      <div
        class="listy-row ${row.state} ${this._expiredRowAnimation(row)} ${row.textColor ? 'has-text-color' : ''}"
        style="${rowStyles}"
      >
        <div
          class="listy-row-chip"
          style="${row.iconBackground ? `background: ${row.iconBackground}` : ''}"
        >
          <ha-icon
            icon="${row.icon}"
            style="${row.iconColor ? `color: ${row.iconColor}` : ''}"
          ></ha-icon>
        </div>

        <div class="listy-row-text">
          <span class="listy-row-title">${row.title}</span>
          <span class="listy-row-subtitle">${row.subtitle}</span>
        </div>

        ${this._renderListyRing(row)}
      </div>
    `;
  }

  /**
   * A row drawn as a head with room underneath: used by the pill look, and by
   * any row whose timer the card can act on. The head ends in the time pill or
   * the ring, whichever look is set; with controls, tapping it opens
   * +5 min, -5 min, pause and cancel below.
   *
   * With controls the row stops its pointer and key events from reaching
   * ha-card, whose tap action would otherwise fire on every button press.
   */
  private _renderListyHeadRow(row: ListRow, look: ListyLook, controls?: ListRowControls): TemplateResult {
    const pill = look === 'pill';
    const expanded = !!controls && this._expandedRowKey === row.key;
    const rowStyles = [
      ...(row.background ? [`background: ${row.background}`] : []),
      ...(row.textColor ? [`--timeflow-listy-row-text: ${row.textColor}`] : []),
    ].join('; ');
    const pillStyles = [
      ...(row.iconBackground ? [`background: ${row.iconBackground}`] : []),
      ...(row.iconColor ? [`color: ${row.iconColor}`] : []),
    ].join('; ');
    const toggle = () => {
      this._expandedRowKey = expanded ? null : row.key;
    };

    return html`
      <div
        class="listy-row has-head is-${look} ${row.state} ${this._expiredRowAnimation(row)} ${row.textColor ? 'has-text-color' : ''} ${expanded ? 'expanded' : ''}"
        style="${look === 'eventy' && row.textColor ? `${rowStyles}; --timeflow-card-text-color: ${row.textColor}` : rowStyles}"
        @click=${controls ? this._swallow : nothing}
        @mousedown=${controls ? this._swallow : nothing}
        @touchstart=${controls ? this._swallow : nothing}
        @touchend=${controls ? this._swallow : nothing}
        @keydown=${controls ? this._swallow : nothing}
      >
        <div
          class="listy-row-head"
          role=${controls ? 'button' : nothing}
          tabindex=${controls ? '0' : nothing}
          aria-expanded=${controls ? String(expanded) : nothing}
          @click=${controls ? toggle : nothing}
          @keydown=${controls
            ? (ev: KeyboardEvent) => {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                toggle();
              }
            }
            : nothing}
        >
          ${look === 'eventy'
            ? html`<div class="card-content-list">${this._renderEventyParts({
              icon: row.icon,
              iconColor: row.iconColor || 'var(--primary-color, var(--primary-text-color))',
              iconBackground: row.iconBackground || 'rgba(var(--rgb-primary-color, 66, 133, 244), 0.15)',
              title: row.title,
              subtitle: row.subtitle,
              value: row.primaryValue ?? 0,
              unit: row.primaryUnit ?? '',
            })}</div>`
            : html`
              <div
                class="listy-row-chip"
                style="${row.iconBackground ? `background: ${row.iconBackground}` : ''}"
              >
                <ha-icon
                  icon="${row.icon}"
                  style="${row.iconColor ? `color: ${row.iconColor}` : ''}"
                ></ha-icon>
              </div>

              <div class="listy-row-text">
                <span class="listy-row-title">${row.title}</span>
                <span class="listy-row-subtitle">${row.subtitle}</span>
              </div>

              ${pill
                ? html`<span class="listy-row-pill" style="${pillStyles}">${this._formatPillTime(row.remaining ?? 0)}</span>`
                : this._renderListyRing(row)}
            `}
        </div>

        ${expanded && controls ? this._renderListyControls(row, controls) : nothing}
      </div>
    `;
  }

  private _renderListyControls(row: ListRow, controls: ListRowControls): TemplateResult {
    const t = this._localize;
    const label = (key: string, fallback: string, args?: Record<string, unknown>) =>
      t ? t(key, args) : fallback;
    const paused = row.state === 'paused';
    const step = LISTY_CONTROL_STEP_SECONDS;
    const minutes = step / 60;

    return html`
      <div class="listy-controls">
        ${controls.adjust ? html`
          <button class="listy-control" @click=${() => this._runTimerListAction(controls, 'add_time', step)}>
            <ha-icon icon="mdi:plus"></ha-icon>
            <span>${label('timer.add_minutes', `+${minutes} min`, { minutes })}</span>
          </button>
          <button
            class="listy-control"
            ?disabled=${(row.remaining ?? 0) <= step}
            @click=${() => this._runTimerListAction(controls, 'subtract_time', step)}
          >
            <ha-icon icon="mdi:minus"></ha-icon>
            <span>${label('timer.subtract_minutes', `-${minutes} min`, { minutes })}</span>
          </button>
        ` : nothing}
        ${controls.pause ? html`
          <button
            class="listy-control"
            @click=${() => this._runTimerListAction(controls, paused ? 'unpause_timer' : 'pause_timer')}
          >
            <ha-icon icon="${paused ? 'mdi:play' : 'mdi:pause'}"></ha-icon>
            <span>${paused ? label('timer.resume', 'Resume') : label('timer.pause', 'Pause')}</span>
          </button>
        ` : nothing}
        ${controls.cancel ? html`
          <button class="listy-control is-cancel" @click=${() => this._runTimerListAction(controls, 'cancel_timer')}>
            <ha-icon icon="mdi:close"></ha-icon>
            <span>${label('timer.cancel', 'Cancel')}</span>
          </button>
        ` : nothing}
      </div>
    `;
  }

  /** Keeps a row's own presses away from the card's tap and hold actions. */
  private _swallow = (ev: Event): void => {
    ev.stopPropagation();
  };

  /**
   * Calls one timer_list action on the row's timer. The row updates itself
   * from the change Home Assistant pushes back, so nothing is changed here.
   */
  private _runTimerListAction(controls: ListRowControls, service: string, seconds?: number): void {
    if (!this.hass) return;
    const data: Record<string, unknown> = { entity_id: controls.entityId, timer_id: controls.timerId };
    if (seconds) data.duration = seconds;
    Promise.resolve(this.hass.callService('timer_list', service, data)).catch((err) => {
      console.warn(`[TimeFlow] timer_list.${service} failed`, err);
    });
  }

  /** "04:12" under an hour, "1:04:12" from one, as a kitchen timer reads. */
  private _formatPillTime(seconds: number): string {
    const total = Math.max(0, Math.ceil(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = String(total % 60).padStart(2, '0');
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}`
      : `${String(minutes).padStart(2, '0')}:${secs}`;
  }

  /**
   * The progress ring. r=16 gives a circumference of 2*pi*16 = 100.53, which is
   * the dasharray the offset below is measured against; changing the radius
   * means changing both.
   */
  private _renderListyRing(row: ListRow): TemplateResult {
    const circumference = LISTY_RING_CIRCUMFERENCE;
    const offset = circumference - (Math.min(100, Math.max(0, row.progress)) / 100) * circumference;

    return html`
      <svg class="listy-row-ring" width="42" height="42" viewBox="0 0 42 42" aria-hidden="true">
        <circle class="listy-ring-track" cx="21" cy="21" r="16" fill="none" stroke-width="4.5"></circle>
        <circle
          class="listy-ring-value"
          cx="21"
          cy="21"
          r="16"
          fill="none"
          stroke-width="4.5"
          stroke-linecap="round"
          stroke-dasharray="${circumference}"
          stroke-dashoffset="${offset}"
          style="${row.ringColor ? `stroke: ${row.ringColor}` : ''}"
        ></circle>
      </svg>
    `;
  }

  /**
   * The empty state gets a pill of its own rather than a line of grey text: a
   * card that keeps its shape when the last timer finishes does not make the
   * dashboard jump.
   */
  private _renderListyEmpty(): TemplateResult {
    const t = this._localize;

    return html`
      <div class="listy-row is-empty">
        <div class="listy-row-chip">
          <ha-icon icon="mdi:timer-sand-empty"></ha-icon>
        </div>
        <div class="listy-row-text">
          <span class="listy-row-title">${t ? t('timer.no_timers') : 'No timers'}</span>
          <span class="listy-row-subtitle">${t ? t('timer.list_quiet') : 'All quiet across devices'}</span>
        </div>
        <svg class="listy-row-ring" width="42" height="42" viewBox="0 0 42 42" aria-hidden="true">
          <circle
            class="listy-ring-track"
            cx="21"
            cy="21"
            r="16"
            fill="none"
            stroke-width="4.5"
          ></circle>
        </svg>
      </div>
    `;
  }

  private _renderCard(): TemplateResult {

    const {
      title,
      subtitle,
      text_color,
      background_color,
      progress_color,
      stroke_width,
      icon_size,
      expired_animation = true,
      expired_text,
      invert_progress = false,
      mode = 'count_down',
      width,
      height,
      aspect_ratio,
      show_months,
      show_days,
      show_hours,
      show_minutes,
      show_seconds,
      compact_format
    } = this._resolvedConfig;

    // Compute effective compact_format state
    const enabledUnits = [this._resolvedConfig.show_years, show_months, this._resolvedConfig.show_weeks, show_days, show_hours, show_minutes, show_seconds].filter(v => v === true).length;
    const useCompact = compact_format === true || (compact_format !== false && enabledUnits >= 3);

    // Get card colors using helper
    const { cardBackground, textColor } = this._getCardColors();
    const mainProgressColor = progress_color || text_color || 'var(--progress-color, #4caf50)';

    // Calculate dynamic circle size based on card dimensions to prevent overflow
    const dynamicCircleSize = this.styleManager.calculateDynamicIconSize(width, height, aspect_ratio, icon_size);
    const dynamicStroke = this.styleManager.calculateDynamicStrokeWidth(dynamicCircleSize, stroke_width);

    // Calculate proportional text sizes
    const proportionalSizes = this.styleManager.calculateProportionalSizes(width, height, aspect_ratio);

    // Generate dimension styles for the card
    const dimensionStyles = this.styleManager.generateCardDimensionStyles(width, height, aspect_ratio);

    // FIXED: Compose CSS styles - only override background/color when user explicitly configured them
    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(textColor ? [`color: ${textColor}`, `--timeflow-card-text-color: ${textColor}`, `--progress-text-color: ${textColor}`] : []),
      `--timeflow-card-progress-color: ${mainProgressColor}`,
      `--timeflow-card-icon-size: ${dynamicCircleSize}px`,
      `--timeflow-card-stroke-width: ${dynamicStroke}`,
      `--timeflow-title-size: ${proportionalSizes.titleSize}rem`,
      `--timeflow-subtitle-size: ${proportionalSizes.subtitleSize}rem`,
      ...dimensionStyles
    ].join('; ');

    // Determine if this is a timer display (timer_entity or auto_discover_*)
    const isTimerDisplay = !!this._resolvedConfig.timer_entity
      || TimerEntityService.hasAutoDiscovery(this._resolvedConfig);
    // For timers, always use compact format by default (show: 5h30m25s); for countdowns, use the calculated useCompact
    const timeFormatCompact = isTimerDisplay ? (compact_format !== false) : useCompact;

    // Compose subtitle text
    let subtitleText: string;
    if (this._resolvedConfig.timer_entity && this._expired && expired_text !== undefined) {
      subtitleText = expired_text;
    } else if (this._resolvedConfig.timer_entity && this.hass) {
      const timerData = TimerEntityService.getTimerData(this._resolvedConfig.timer_entity, this.hass);
      if (timerData) {
        // If expired and it's an Alexa or Google timer, show dynamic "timer complete" text (with label when available)
        if (this._expired && (timerData.isAlexaTimer || timerData.isGoogleTimer)) {
          subtitleText = TimerEntityService.getTimerSubtitle(
            timerData,
            this._resolvedConfig.show_seconds !== false,
            this._localize || undefined,
            timeFormatCompact,
            this._resolvedConfig.show_name_in_countdown !== false
          );
        } else if (!this._expired) {
          subtitleText = subtitle || TimerEntityService.getTimerSubtitle(
            timerData,
            this._resolvedConfig.show_seconds !== false,
            this._localize || undefined,
            timeFormatCompact,
            this._resolvedConfig.show_name_in_countdown !== false
          );
        } else {
          subtitleText = expired_text || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact);
        }
      } else {
        subtitleText = this._expired ? (expired_text || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact)) : (subtitle || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact));
      }
    } else {
      // In auto-discovery, always defer to service subtitle (handles Alexa finished/none states)
      if (this._resolvedConfig.auto_discover_alexa) {
        subtitleText = subtitle || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact);
      } else {
        subtitleText = this._expired ? (expired_text || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact)) : (subtitle || this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact));
      }
    }

    // Compose title text with fallback using helper
    const titleText = this._getTitleText();

    // Get card classes using helper
    const cardClasses = this._getCardClasses(expired_animation);

    // Get action config using helper
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();
    const hasHeaderIcon = this._hasHeaderIcon();
    const displayProgress = invert_progress ? 100 - this._progress : this._progress;
    const progressAriaLabel = `${mode === 'count_up' ? 'Elapsed' : 'Countdown'} progress: ${Math.round(displayProgress)}%`;

    return html`
      <ha-card 
        class="${cardClasses}" 
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content">
          <header class="header" style="${hasHeaderIcon ? `--header-icon-container-size: calc(${proportionalSizes.titleSize}rem * 1.3 + ${proportionalSizes.subtitleSize}rem * 1.2 + 2px); --header-icon-size: calc(${proportionalSizes.titleSize}rem * 0.9 + ${proportionalSizes.subtitleSize}rem * 0.7);` : ''}">
            ${hasHeaderIcon ? html`
              <div class="header-icon" style="${this._resolvedConfig.header_icon_background ? `background: ${this._resolvedConfig.header_icon_background}; border-radius: var(--ha-card-border-radius, 12px);` : ''}">
                <ha-icon 
                  icon="${this._resolvedConfig.header_icon}"
                  style="color: ${this._resolvedConfig.header_icon_color || 'var(--primary-text-color)'}"
                ></ha-icon>
              </div>
            ` : ''}
            <div class="title-section">
              <h2 class="title" aria-live="polite">${titleText}</h2>
              <p class="subtitle" aria-live="polite">${subtitleText}</p>
            </div>
          </header>
          
          <div class="content" role="group" aria-label="Countdown Progress">
            <div class="progress-section">
              <progress-circle
                class="progress-circle"
                .progress="${displayProgress}"
                .color="${mainProgressColor}"
                .size="${dynamicCircleSize}"
                .strokeWidth="${dynamicStroke}"
                .bgStroke="${this._resolvedConfig.progress_bg_stroke || '#FFFFFF1A'}"
                .bgOpacity="${this._resolvedConfig.progress_bg_opacity ?? null}"
                aria-label="${progressAriaLabel}"
              ></progress-circle>
            </div>
          </div>
        </div>
      </ha-card>
    `;
  }

  /**
   * Renders the Eventy style - compact horizontal view with icon, title/subtitle, and countdown
   */
  private _renderEventyCard(): TemplateResult {
    const {
      title,
      subtitle,
      text_color,
      background_color,
      expired_animation = true,
      expired_text,
      mode = 'count_down',
      header_icon,
      header_icon_color,
      header_icon_background,
      show_months,
      show_days,
      show_hours,
      show_minutes,
      show_seconds,
      compact_format
    } = this._resolvedConfig;

    // Determine the primary countdown unit to display prominently
    const { primaryValue, primaryUnit } = this._getPrimaryCountdownUnit();

    // Get card colors using helper
    const { cardBackground, textColor } = this._getCardColors();

    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(textColor ? [`color: ${textColor}`, `--timeflow-card-text-color: ${textColor}`] : []),
    ].join('; ');

    // Get card classes using helper
    const cardClasses = this._getCardClasses(expired_animation);

    // Compose subtitle text - for Eventy style, show formatted target date
    let subtitleText: string;
    if (subtitle) {
      // Use custom subtitle if provided
      subtitleText = subtitle;
    } else if (this._expired) {
      // Show expired text when countdown is complete
      subtitleText = expired_text ?? 'Completed';
    } else {
      // Format the relevant anchor date for display (e.g., "Tue, Feb 3")
      subtitleText = this._formatTargetDate();
    }

    // Get title text using helper
    const titleText = this._getTitleText();

    // Get action config using helper
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();
    const hasHeaderIcon = this._hasHeaderIcon(header_icon);

    return html`
      <ha-card 
        class="${cardClasses}" 
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content-list ${hasHeaderIcon ? '' : 'no-list-icon'}">
          ${this._renderEventyParts({
            icon: hasHeaderIcon ? header_icon : undefined,
            iconColor: header_icon_color || 'var(--primary-color, var(--primary-text-color))',
            iconBackground: header_icon_background || 'rgba(var(--rgb-primary-color, 66, 133, 244), 0.15)',
            title: titleText,
            subtitle: subtitleText,
            value: primaryValue,
            unit: primaryUnit,
          })}
        </div>
      </ha-card>
    `;
  }

  /**
   * The inside of an eventy card: icon, title and subtitle, and the one big
   * number with its unit. The eventy card draws it once inside its ha-card;
   * a list with countdown_style: eventy draws it once per row.
   */
  private _renderEventyParts(parts: {
    icon?: string;
    iconColor: string;
    iconBackground: string;
    title: string;
    subtitle: string;
    value: number | string;
    unit: string;
  }): TemplateResult {
    return html`
      ${parts.icon ? html`
        <div 
          class="list-icon" 
          style="background: ${parts.iconBackground};"
        >
          <ha-icon 
            icon="${parts.icon}"
            style="color: ${parts.iconColor}"
          ></ha-icon>
        </div>
      ` : ''}

      <div class="list-title-section">
        <h2 class="list-title">${parts.title}</h2>
        <p class="list-subtitle">${parts.subtitle}</p>
      </div>

      <div class="list-countdown">
        <span class="list-countdown-value">${parts.value}</span>
        <span class="list-countdown-unit">${parts.unit}</span>
      </div>
    `;
  }

  /**
   * Renders the Classic Compact style - horizontal view with icon, title/subtitle, and progress circle
   */
  private _renderClassicCompactCard(): TemplateResult {
    const {
      title,
      subtitle,
      text_color,
      background_color,
      progress_color,
      stroke_width = 15,
      icon_size = 100,
      expired_animation = true,
      expired_text,
      invert_progress = false,
      mode = 'count_down',
      header_icon,
      header_icon_color,
      header_icon_background,
      compact_format
    } = this._resolvedConfig;

    // Get card colors using helper
    const { cardBackground, textColor } = this._getCardColors();

    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(textColor ? [`color: ${textColor}`, `--timeflow-card-text-color: ${textColor}`] : []),
    ].join('; ');

    // Get card classes using helper
    const cardClasses = this._getCardClasses(expired_animation);

    // Compose subtitle text - show countdown time like classic
    const timeFormatCompact = compact_format !== false;
    let subtitleText: string;
    if (subtitle) {
      subtitleText = subtitle;
    } else if (this._expired) {
      subtitleText = expired_text ?? 'Completed';
    } else {
      subtitleText = this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact);
    }

    // Get title text using helper
    const titleText = this._getTitleText();

    // Get action config using helper
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();
    const hasHeaderIcon = this._hasHeaderIcon(header_icon);
    const displayProgress = invert_progress ? 100 - this._progress : this._progress;
    const progressAriaLabel = `${mode === 'count_up' ? 'Elapsed' : 'Countdown'} progress: ${Math.round(displayProgress)}%`;

    // Calculate dynamic circle size for compact layout (smaller than classic)
    const baseCircleSize = icon_size || 100;
    const compactCircleSize = Math.min(baseCircleSize, 50); // Max 50px for compact
    const compactStroke = Math.max(4, (stroke_width || 15) * 0.4); // Proportionally thinner

    // Get progress color
    const mainProgressColor = progress_color || 'var(--primary-color)';

    return html`
      <ha-card 
        class="${cardClasses}" 
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content-compact ${hasHeaderIcon ? '' : 'no-compact-icon'}">
          ${hasHeaderIcon ? html`
            <div 
              class="compact-icon" 
              style="background: ${header_icon_background || 'rgba(var(--rgb-primary-color, 66, 133, 244), 0.15)'};"
            >
              <ha-icon 
                icon="${header_icon}"
                style="color: ${header_icon_color || 'var(--primary-color, var(--primary-text-color))'}"
              ></ha-icon>
            </div>
          ` : ''}
          
          <!-- Title & Subtitle -->
          <div class="compact-title-section">
            <h2 class="compact-title">${titleText}</h2>
            <p class="compact-subtitle">${subtitleText}</p>
          </div>
          
          <!-- Progress Circle -->
          <div class="compact-progress">
            <progress-circle
              .progress="${displayProgress}"
              .color="${mainProgressColor}"
              .size="${compactCircleSize}"
              .strokeWidth="${compactStroke}"
              .bgStroke="${this._resolvedConfig.progress_bg_stroke || '#FFFFFF1A'}"
              .bgOpacity="${this._resolvedConfig.progress_bg_opacity ?? null}"
              aria-label="${progressAriaLabel}"
            ></progress-circle>
          </div>
        </div>
      </ha-card>
    `;
  }

  /**
   * Renders the Gridy style - title/status row with a dot-grid progress indicator.
   */
  /**
   * Finest unit whose dot count still fits under GRID_DOT_PREFERRED, so the grid
   * stays readable without throwing away resolution. A fortnight lands on days
   * (14), a month on days (30), an afternoon on hours (6), an hour on minutes.
   */
  private _pickGridDotUnit(totalMs: number): string {
    for (const unit of GRID_DOT_UNIT_ORDER) {
      if (totalMs / GRID_DOT_UNIT_MS[unit] <= GRID_DOT_PREFERRED) {
        return unit;
      }
    }
    return 'month';
  }

  /**
   * Dot count for the gridy grid. Returns 0 to keep the fixed rows x columns
   * grid, which is what happens when grid_dots is unset or the window is
   * unbounded (an open-ended count_up has no timeframe to divide up).
   */
  /**
   * Rows to wrap the dot grid into. 0 means auto, which lets the grid pick the
   * shape that fits the card width. Only meaningful alongside a dot count -
   * without one the grid keeps its fixed rows x columns shape.
   */
  /** Preferred dot diameter in px. Dots may still grow past this to fill the card. */
  private _resolveGridDotSize(): number {
    const size = Number(this._resolvedConfig.grid_dot_size);
    if (!Number.isFinite(size) || size <= 0) {
      return GRID_DOT_SIZE_DEFAULT;
    }
    return Math.max(GRID_DOT_SIZE_MIN, Math.min(Math.round(size), GRID_DOT_SIZE_MAX));
  }

  private _resolveGridRows(): number {
    const { grid_rows } = this._resolvedConfig;
    if (grid_rows === undefined || grid_rows === null || grid_rows === '' || grid_rows === 'auto') {
      return 0;
    }
    const rows = Number(grid_rows);
    if (!Number.isFinite(rows) || rows <= 0) {
      return 0;
    }
    return Math.min(Math.floor(rows), GRID_ROW_MAX);
  }

  private _resolveGridDotCount(): number {
    const { grid_dots, grid_dot_unit } = this._resolvedConfig;

    // The visual editor hands back strings, so accept "14" as readily as 14.
    const explicit = typeof grid_dots === 'number' ? grid_dots : Number(grid_dots);
    if (grid_dots !== undefined && grid_dots !== null && grid_dots !== '' &&
        Number.isFinite(explicit) && explicit > 0) {
      return Math.max(1, Math.min(Math.floor(explicit), GRID_DOT_MAX));
    }
    if (grid_dots !== 'auto') return 0;

    const totalMs = this._totalDurationMs;
    if (!Number.isFinite(totalMs) || totalMs <= 0) return 0;

    const unit = grid_dot_unit && grid_dot_unit !== 'auto'
      ? grid_dot_unit
      : this._pickGridDotUnit(totalMs);
    const unitMs = GRID_DOT_UNIT_MS[unit] || GRID_DOT_UNIT_MS.day;

    return Math.max(GRID_DOT_MIN, Math.min(Math.round(totalMs / unitMs), GRID_DOT_MAX));
  }

  private _renderGridyCard(): TemplateResult {
    const {
      subtitle,
      text_color,
      background_color,
      progress_color,
      expired_animation = true,
      expired_text,
      invert_progress = false,
      mode = 'count_down',
      width,
      height,
      aspect_ratio,
      compact_format,
    } = this._resolvedConfig;

    const { cardBackground, textColor } = this._getCardColors();
    const mainProgressColor = progress_color || text_color || 'var(--progress-color, #4caf50)';
    const dimensionStyles = this.styleManager.generateCardDimensionStyles(width, height, aspect_ratio);
    const proportionalSizes = this.styleManager.calculateProportionalSizes(width, height, aspect_ratio);
    const columns = 20;
    const minColumns = 10;
    const rows = 5;
    const gap = 6;
    const dotSize = this._resolveGridDotSize();
    const totalDots = this._resolveGridDotCount();
    const gridRows = this._resolveGridRows();

    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(textColor ? [`color: ${textColor}`, `--timeflow-card-text-color: ${textColor}`] : []),
      `--timeflow-title-size: ${Math.max(1.25, proportionalSizes.titleSize * 0.95)}rem`,
      `--timeflow-subtitle-size: ${Math.max(0.95, proportionalSizes.subtitleSize * 0.95)}rem`,
      ...dimensionStyles
    ].join('; ');

    const timeFormatCompact = compact_format !== false;
    let statusText: string;
    if (subtitle) {
      statusText = subtitle;
    } else if (this._expired) {
      statusText = expired_text ?? 'Completed';
    } else {
      statusText = this.countdownService.getSubtitle(this._resolvedConfig, this.hass, this._localize || undefined, timeFormatCompact);
    }

    const titleText = this._getTitleText();
    const cardClasses = this._getCardClasses(expired_animation);
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();
    const displayProgress = invert_progress ? 100 - this._progress : this._progress;
    const progressAriaLabel = `${mode === 'count_up' ? 'Elapsed' : 'Countdown'} progress: ${Math.round(displayProgress)}%`;

    return html`
      <ha-card
        class="${cardClasses}"
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content-gridy">
          <div class="gridy-header">
            <div class="gridy-title-group">
              <h2 class="gridy-title" aria-live="polite">${titleText}</h2>
            </div>
            <p class="gridy-status" aria-live="polite">${statusText}</p>
          </div>

          <div class="gridy-progress" role="group" aria-label="${mode === 'count_up' ? 'Elapsed Progress' : 'Countdown Progress'}">
            <progress-grid
              .progress="${displayProgress}"
              .color="${mainProgressColor}"
              .bgStroke="${this._resolvedConfig.progress_bg_stroke || '#FFFFFF1A'}"
              .bgOpacity="${this._resolvedConfig.progress_bg_opacity ?? null}"
              .fullWidth="${true}"
              .minColumns="${minColumns}"
              .rows="${rows}"
              .columns="${columns}"
              .totalDots="${totalDots}"
              .fixedRows="${gridRows}"
              .dotSize="${dotSize}"
              .gap="${gap}"
              aria-label="${progressAriaLabel}"
            ></progress-grid>
          </div>
        </div>
      </ha-card>
    `;
  }

  /**
   * Renders the Minimal Square style - single centered unit inside a progress circle.
   */
  private _renderMinimalSquareCard(): TemplateResult {
    const {
      progress_color,
      progress_bg_stroke,
      stroke_width,
      icon_size,
      expired_animation = true,
      invert_progress = false,
      mode = 'count_down',
      width,
      height,
      aspect_ratio,
    } = this._resolvedConfig;

    const { cardBackground, textColor } = this._getCardColors();
    const displayTextColor = textColor || this._getContrastTextColor(cardBackground) || '';
    const mainProgressColor = progress_color || textColor || 'var(--progress-color, #4caf50)';

    // Ring geometry is taken straight from the config. The card is content-sized
    // (getGridOptions asks for rows: 'auto'), so there is no slot to fit into and
    // no need to estimate one - icon_size and stroke_width mean what they say.
    const circleSize = Math.max(
      MINIMAL_SQUARE_MIN_SIZE,
      Math.min(typeof icon_size === 'number' ? icon_size : MINIMAL_SQUARE_DEFAULT_SIZE, MINIMAL_SQUARE_MAX_SIZE)
    );
    // Deliberately bypasses StyleManager's MIN_STROKE floor: this style is built
    // around a thick ring, and a hairline ring is a valid look here.
    const resolvedStroke = typeof stroke_width === 'number'
      ? Math.max(1, Math.min(stroke_width, Math.floor(circleSize / 2)))
      : MINIMAL_SQUARE_DEFAULT_STROKE;

    // Type scale is anchored to the ring so the proportions hold at any icon_size:
    // a 100px ring gives 1.8rem / 0.52rem, matching the reference design.
    const valueSize = Math.max(0.9, Math.min(5, circleSize * 0.018));
    const unitSize = Math.max(0.42, Math.min(1.2, circleSize * 0.0052));
    const centerPadding = Math.max(6, Math.round(circleSize * 0.08));

    const displayProgress = invert_progress ? 100 - this._progress : this._progress;
    const progressAriaLabel = `${mode === 'count_up' ? 'Elapsed' : 'Countdown'} progress: ${Math.round(displayProgress)}%`;
    const primaryUnit = this.countdownService.getPrimaryDisplayUnit(this._resolvedConfig);
    const mainDisplay = this.countdownService.getMainDisplay(this._resolvedConfig, this.hass);
    const hasNumericValue = /^-?\d+$/.test(mainDisplay.value);
    const centerValue = hasNumericValue ? primaryUnit.value.toString() : mainDisplay.value;
    const centerUnit = hasNumericValue
      ? getLocalizedEventyLabel(primaryUnit.unit, primaryUnit.value, this._localize || undefined)
      : '';

    const dimensionStyles = this.styleManager.generateCardDimensionStyles(width, height, aspect_ratio);
    const cardStyles = [
      ...(cardBackground ? [`background: ${cardBackground}`, `--timeflow-card-background-color: ${cardBackground}`] : []),
      ...(displayTextColor ? [`color: ${displayTextColor}`, `--timeflow-card-text-color: ${displayTextColor}`, `--progress-text-color: ${displayTextColor}`] : []),
      `--timeflow-card-progress-color: ${mainProgressColor}`,
      `--timeflow-minimal-value-size: ${valueSize}rem`,
      `--timeflow-minimal-unit-size: ${unitSize}rem`,
      `--timeflow-minimal-shell-size: ${circleSize}px`,
      `--timeflow-minimal-center-padding: ${centerPadding}px`,
      ...dimensionStyles
    ].join('; ');

    const cardClasses = this._getCardClasses(expired_animation);
    const { configWithDefaults, shouldEnableActions } = this._getActionConfig();

    return html`
      <ha-card
        class="${cardClasses}"
        style="${cardStyles}"
        ?actionHandler=${shouldEnableActions}
        .actionHandler=${shouldEnableActions ? createActionHandler(configWithDefaults) : undefined}
        @action=${shouldEnableActions && this.hass ? createHandleAction(this.hass, configWithDefaults) : undefined}
      >
        <div class="card-content-minimal-square">
          <div class="minimal-square-progress">
            <div class="minimal-square-shell" role="group" aria-label="${progressAriaLabel}">
              <progress-circle
                class="minimal-square-circle"
                .progress="${displayProgress}"
                .color="${mainProgressColor}"
                .size="${circleSize}"
                .strokeWidth="${resolvedStroke}"
                .bgStroke="${progress_bg_stroke || MINIMAL_SQUARE_TRACK_COLOR}"
                .bgOpacity="${this._resolvedConfig.progress_bg_opacity ?? null}"
                aria-label="${progressAriaLabel}"
              ></progress-circle>

              <div class="minimal-square-center" aria-live="polite">
                <p class="minimal-square-value">${centerValue}</p>
                ${centerUnit ? html`<p class="minimal-square-unit">${centerUnit}</p>` : ''}
              </div>
            </div>
          </div>
        </div>
      </ha-card>
    `;
  }

  /**
   * Gets the primary countdown value and unit to display in Eventy layout
   * Returns the largest non-zero unit (e.g., "11" and "DAYS")
   * Auto-switches to next available unit when current unit reaches 0 (same as Classic style)
   * Supports localization for multi-language displays
   */
  private _getPrimaryCountdownUnit(): { primaryValue: number; primaryUnit: string } {
    const t = this._localize || undefined;
    const primaryUnit = this.countdownService.getPrimaryDisplayUnit(this._resolvedConfig);
    return {
      primaryValue: primaryUnit.value,
      primaryUnit: getLocalizedEventyLabel(primaryUnit.unit, primaryUnit.value, t)
    };
  }

  /**
   * Formats the target date for display in Eventy style (e.g., "Tue, Feb 3")
   */
  private _formatTargetDate(): string {
    const targetDate = this._resolvedConfig.target_date;
    if (!targetDate) return '';

    try {
      const date = DateParser.toLocalDate(targetDate);
      if (isNaN(date.getTime())) return '';

      // Get user's locale from Home Assistant or browser
      const locale = this.hass?.locale?.language || navigator.language || 'en';

      // Format: "Tue, Feb 3" style
      const options: Intl.DateTimeFormatOptions = {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      };

      return date.toLocaleDateString(locale, options);
    } catch {
      return '';
    }
  }

  /**
   * Gets card background and text colors with proper fallbacks
   */
  private _getCardColors(): { cardBackground: string; textColor: string } {
    const { background_color, text_color } = this._resolvedConfig;
    return {
      cardBackground: background_color || '',
      textColor: text_color || ''
    };
  }

  /**
   * Picks a readable fallback text color for simple hex/rgb custom backgrounds.
   * Returns empty string when the background can't be parsed, so theme defaults still apply.
   */
  private _getContrastTextColor(backgroundColor: string): string {
    if (!backgroundColor) return '';

    const hex = backgroundColor.trim();
    const rgbMatch = hex.match(/^rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    let r: number;
    let g: number;
    let b: number;

    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
      const normalized = hex.length === 4
        ? `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`
        : hex;
      r = parseInt(normalized.slice(1, 3), 16);
      g = parseInt(normalized.slice(3, 5), 16);
      b = parseInt(normalized.slice(5, 7), 16);
    } else if (rgbMatch) {
      r = Math.max(0, Math.min(255, Number(rgbMatch[1])));
      g = Math.max(0, Math.min(255, Number(rgbMatch[2])));
      b = Math.max(0, Math.min(255, Number(rgbMatch[3])));
    } else {
      return '';
    }

    const luminance = ((0.2126 * r) + (0.7152 * g) + (0.0722 * b)) / 255;
    return luminance < 0.5 ? '#f5f1eb' : '#171513';
  }

  /**
   * Gets card CSS classes based on initialization and expired state
   */
  private _getCardClasses(expired_animation: boolean = true): string {
    return [
      this._initialized ? 'initialized' : '',
      (this._expired && expired_animation) ? 'expired' : ''
    ].filter(Boolean).join(' ');
  }

  /**
   * Gets title text with fallback logic for timers and auto-discovery
   */
  private _getTitleText(): string {
    const { title, expired_text = '', mode = 'count_down' } = this._resolvedConfig;
    
    if (title !== undefined && title !== null && !(typeof title === 'string' && title.trim() === '')) {
      return title;
    }
    
    // Fallback: try to get title from timer entity
    if (this._resolvedConfig.timer_entity && this.hass) {
      return TimerEntityService.getTimerTitle(this._resolvedConfig.timer_entity, this.hass);
    }
    
    // Fallback: for auto-discovery or expired state
    if (TimerEntityService.hasAutoDiscovery(this._resolvedConfig)) {
      return 'Countdown Timer';
    }
    
    if (mode === 'count_up') {
      return 'Elapsed Time';
    }

    return this._expired ? expired_text || 'Countdown Timer' : 'Countdown Timer';
  }

  /**
   * Gets action handler configuration with proper defaults
   */
  private _getActionConfig(): { configWithDefaults: CardConfig; shouldEnableActions: boolean } {
    const configWithDefaults = { ...this._resolvedConfig };
    
    // Map timer_entity to entity field for action handling compatibility
    if (configWithDefaults.timer_entity && !configWithDefaults.entity) {
      configWithDefaults.entity = configWithDefaults.timer_entity;
    }
    
    // Set default tap action if entity exists but no tap action defined
    if (configWithDefaults.entity && !configWithDefaults.tap_action) {
      configWithDefaults.tap_action = { action: 'more-info' };
    }
    
    const shouldEnableActions = !!(configWithDefaults.tap_action || configWithDefaults.hold_action || configWithDefaults.double_tap_action);
    
    return { configWithDefaults, shouldEnableActions };
  }

  /**
   * Returns true only when a non-empty header icon value was explicitly configured.
   */
  private _hasHeaderIcon(icon: unknown = this._resolvedConfig?.header_icon): boolean {
    return typeof icon === 'string' && icon.trim().length > 0;
  }

  /**
   * Helper: Returns card size (in Home Assistant's grid rows approx)
   */
  getCardSize(): number {
    // A hidden card draws nothing, so it must claim no rows either.
    if (this._hidden && !this.editMode) return 0;

    const { aspect_ratio = '2/1', height, style } = this.config;
    
    // Eventy style is always compact (1 row)
    if (style === 'eventy') {
      return 1;
    }

    // The list grows with the number of timers, so its height cannot be read off
    // the config the way every other style's can: one row for the header plus
    // one per row on screen. listAllTimers already caps the timers; pinned rows
    // are never capped, so capping here again undercounted them.
    if (style === 'listy') {
      return 1 + Math.max(1, this._listRows.length);
    }
    
    if (height) {
      const heightValue = parseInt(typeof height === 'string' ? height : height.toString());
      if (heightValue <= 100) return 1;
      if (heightValue <= 150) return 2;
      if (heightValue <= 200) return 3;
      return 4;
    }
    if (aspect_ratio) {
      const [width, height] = aspect_ratio.split('/').map(Number);
      if (!width || !height) return 3;
      const ratio = height / width;
      if (ratio >= 1.5) return 4;
      if (ratio >= 1) return 3;
      if (ratio >= 0.75) return 2;
      return 2;
    }
    return 3;
  }

  /**
   * Helper: Returns grid sizing hints for Home Assistant Sections view.
   * This lets compact styles claim a smaller slot instead of always taking full width.
   */
  getGridOptions(): { rows?: number | 'auto'; columns?: number | 'full'; min_rows?: number; max_rows?: number; min_columns?: number; max_columns?: number } | undefined {
    const { style, grid_options } = this.config;

    if (style === 'minimal-square') {
      // Sections view: a section is 12 columns (~30px each). columns: 4 => a third of
      // the section width, which is about as wide as the ring needs. rows: 'auto' lets
      // the card take its height from the ring itself rather than snapping to a row
      // count - fixing rows here is what previously left the card short or letterboxed.
      // All of it stays overridable via grid_options in YAML or the HA size picker.
      const go = grid_options || {};
      return {
        rows: go.rows ?? 'auto',
        columns: go.columns ?? 4,
        min_rows: go.min_rows,
        max_rows: go.max_rows,
        min_columns: go.min_columns ?? 2,
        max_columns: go.max_columns,
      };
    }

    return undefined;
  }

  // Static version info
  static get version() {
    return '4.2.1';
  }
}
