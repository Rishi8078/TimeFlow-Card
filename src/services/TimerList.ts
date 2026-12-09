import { HomeAssistant, UnsubscribeFunc } from '../types/index';
import { TimerData } from './Timer';

/**
 * Timer lists, the `timer_list` entities Home Assistant added in 2026.12.
 *
 * ESPHome voice satellites, Voice PE included, keep the timers set by voice in
 * one of these, so their rows are drawn as voice rows.
 *
 * The entity's state is only the number of running timers; the timers are not
 * in hass.states at all. They come from the `timer_list/item/subscribe`
 * websocket command, which sends every timer once and then one change per
 * create, pause, resume, time change, finish, cancel or removal. Adding time
 * and cancelling leave the entity state untouched, so watching the entity
 * alone would miss both.
 *
 * One subscription per list serves every card on the page, and all of them are
 * dropped when the last card goes away.
 */
interface RawTimer {
  timer_id: string;
  name: string | null;
  status: 'active' | 'paused' | 'finished' | 'cancelled';
  total_duration: number;
  finishes_at: string | null;
  paused_remaining: number | null;
}

type ListMessage =
  | { type: 'timers'; timers: RawTimer[] }
  | { type: 'change'; event_type: string; timer: RawTimer };

interface ListSubscription {
  timers: Map<string, RawTimer>;
  unsub: Promise<UnsubscribeFunc> | null;
  // The entity state a subscribe failed against. Retried once the state moves
  // on, rather than on every pass.
  failedOn?: unknown;
}

/** The supported_features bits the row controls care about. */
export const TIMER_LIST_FEATURE = { PAUSE: 2, CANCEL: 4, ADD_TIME: 8 } as const;

const lists = new Map<string, ListSubscription>();
const listeners = new Set<() => void>();

export class TimerListService {
  static isTimerList(entityId: string): boolean {
    return typeof entityId === 'string' && entityId.startsWith('timer_list.');
  }

  /** Called on every change to any list, so a card can recompute. */
  static listen(onChange: () => void): void {
    listeners.add(onChange);
  }

  static unlisten(onChange: () => void): void {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      for (const entityId of Array.from(lists.keys())) this.drop(entityId);
    }
  }

  /**
   * The subscription for one list, started if it is not running yet.
   *
   * Home Assistant refuses to subscribe to an unavailable list, and a list that
   * was reloaded starts empty while the old subscription stays tied to the
   * removed entity. So an unavailable list drops its subscription, and the next
   * pass after it comes back starts a fresh one. A dropped websocket needs
   * nothing here: the connection resubscribes by itself and sends every timer
   * again.
   */
  private static ensure(hass: HomeAssistant, entityId: string): ListSubscription | undefined {
    const state = hass?.states?.[entityId];
    let sub = lists.get(entityId);

    if (!state || state.state === 'unavailable') {
      if (sub) this.drop(entityId);
      return undefined;
    }

    if (sub && (sub.unsub || sub.failedOn === state)) return sub;

    const conn = hass.connection;
    if (!conn || typeof conn.subscribeMessage !== 'function') return sub;

    if (!sub) {
      sub = { timers: new Map(), unsub: null };
      lists.set(entityId, sub);
    }
    const target = sub;
    target.failedOn = undefined;
    target.unsub = conn.subscribeMessage<ListMessage>(
      (msg) => this.apply(entityId, target, msg),
      { type: 'timer_list/item/subscribe', entity_id: entityId }
    );
    target.unsub.catch(() => {
      if (lists.get(entityId) !== target) return;
      target.unsub = null;
      target.failedOn = state;
    });
    return sub;
  }

  private static apply(entityId: string, sub: ListSubscription, msg: ListMessage): void {
    if (lists.get(entityId) !== sub || !msg) return;

    if (msg.type === 'timers') {
      const timers = Array.isArray(msg.timers) ? msg.timers : [];
      sub.timers = new Map(timers.map((timer) => [String(timer.timer_id), timer]));
    } else if (msg.type === 'change' && msg.timer && msg.timer.timer_id != null) {
      const timerId = String(msg.timer.timer_id);
      if (msg.event_type === 'removed') {
        sub.timers.delete(timerId);
      } else {
        sub.timers.set(timerId, msg.timer);
      }
    } else {
      return;
    }

    listeners.forEach((onChange) => onChange());
  }

  private static drop(entityId: string): void {
    const sub = lists.get(entityId);
    lists.delete(entityId);
    sub?.unsub?.then((unsub) => unsub()).catch(() => {});
  }

  /** The device the list belongs to ("Bedroom Speaker"), else the list's own name. */
  private static deviceName(entityId: string, hass: HomeAssistant): string {
    const deviceId = hass?.entities?.[entityId]?.device_id;
    const device = deviceId ? hass?.devices?.[deviceId] : undefined;
    const registryName = (device?.name_by_user || device?.name)?.trim();
    if (registryName) return registryName;
    const friendly = hass?.states?.[entityId]?.attributes?.friendly_name;
    if (typeof friendly === 'string' && friendly.trim()) return friendly.trim();
    return entityId.split('.')[1]?.replace(/_/g, ' ') || 'Voice Satellite';
  }

  /**
   * Every running or paused timer on one list.
   *
   * Finished and cancelled timers stay in the list as history long after they
   * are useful, so they are left out. Time left is counted from `finishes_at`
   * on every pass: the `remaining` a message carries is only true at the moment
   * it was sent.
   */
  static parseAllTimers(entityId: string, hass: HomeAssistant): TimerData[] {
    const sub = this.ensure(hass, entityId);
    if (!sub || sub.timers.size === 0) return [];

    const nowMs = Date.now();
    const device = this.deviceName(entityId, hass);
    const timers: TimerData[] = [];

    for (const raw of sub.timers.values()) {
      const isActive = raw.status === 'active';
      if (!isActive && raw.status !== 'paused') continue;

      const endMs = isActive && raw.finishes_at ? Date.parse(raw.finishes_at) : NaN;
      const remaining = isActive
        ? (Number.isFinite(endMs) ? Math.max(0, Math.ceil((endMs - nowMs) / 1000)) : 0)
        : Math.max(0, Math.ceil(Number(raw.paused_remaining) || 0));

      // total_duration never shrinks and grows when time is added, which is
      // the span the ring should measure.
      const duration = Math.max(Number(raw.total_duration) || 0, remaining);
      const progress = duration > 0
        ? Math.min(100, Math.max(0, ((duration - remaining) / duration) * 100))
        : 0;

      timers.push({
        isActive,
        isPaused: !isActive,
        duration,
        remaining,
        finishesAt: isActive && remaining > 0 ? new Date(endMs) : null,
        progress,
        finished: false,
        isVoiceSatelliteTimer: true,
        userDefinedLabel: raw.name?.trim() || undefined,
        timerId: String(raw.timer_id),
        entityId,
        deviceName: device,
      });
    }

    return timers;
  }

  /**
   * The timer a single-timer card should follow: the running one finishing
   * first, or a paused one only when nothing is running.
   */
  static getTimerListData(entityId: string, hass: HomeAssistant): TimerData | null {
    const timers = this.parseAllTimers(entityId, hass);
    if (timers.length === 0) return null;
    return timers.reduce((best, timer) => {
      if (best.isActive !== timer.isActive) return best.isActive ? best : timer;
      return timer.remaining < best.remaining ? timer : best;
    });
  }

  /**
   * Every timer list on the system. Idle ones go to `onCandidate` too, so the
   * card watches them for the moment a timer appears, the same contract the
   * other discovery follows.
   */
  static discoverTimerLists(
    hass: HomeAssistant,
    onCandidate?: (entityId: string) => void
  ): string[] {
    if (!hass || !hass.states) return [];

    const found: string[] = [];
    for (const entityId in hass.states) {
      if (!this.isTimerList(entityId)) continue;
      onCandidate?.(entityId);
      if (this.parseAllTimers(entityId, hass).length > 0) {
        found.push(entityId);
      }
    }
    return found;
  }
}
