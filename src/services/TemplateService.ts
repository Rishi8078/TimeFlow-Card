import { HomeAssistant, TimeFlowCard, RenderTemplateResult, subscribeRenderTemplate, UnsubscribeFunc } from '../types/index';

/**
 * CacheManager - Simple cache with time-based expiration 
 * Used to persist template results across disconnect/reconnect
 */
class CacheManager<T> {
  private _expiration?: number;
  private _cache = new Map<string, T>();

  constructor(expiration?: number) {
    this._expiration = expiration;
  }

  public get(key: string): T | undefined {
    return this._cache.get(key);
  }

  public set(key: string, value: T): void {
    this._cache.set(key, value);
    if (this._expiration) {
      window.setTimeout(() => this._cache.delete(key), this._expiration);
    }
  }

  public has(key: string): boolean {
    return this._cache.has(key);
  }

  public delete(key: string): boolean {
    return this._cache.delete(key);
  }

  public clear(): void {
    this._cache.clear();
  }
}

// Global cache for template results - persists across card reconnects (1 minute expiration)
const templateCache = new CacheManager<RenderTemplateResult>(60000);

/**
 * TemplateService - Handles Home Assistant template evaluation using WebSocket subscriptions
 * 
 * KEY CHANGES from HTTP API approach:
 * - Uses WebSocket subscriptions (subscribeRenderTemplate) instead of HTTP POST
 * - Real-time updates when template dependencies change
 * - Significantly fewer API calls (only one subscription per unique template)
 * - No polling needed - HA pushes updates automatically
 */
/** True for a value shaped like an entity id, such as input_datetime.next_day_off. */
export function looksLikeEntityId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/.test(value);
}

export class TemplateService {
  // Map of template string -> subscription unsubscribe function
  private _unsubRenderTemplates: Map<string, Promise<UnsubscribeFunc>> = new Map();

  // Map of template string -> current result
  private _templateResults: Map<string, RenderTemplateResult> = new Map();

  // Templates used by the current card update pass.
  private _activeTemplates: Set<string> = new Set();

  // Reference to the card component
  public card?: TimeFlowCard;

  // Flag to track connection state
  private _connected: boolean = false;

  // Entity ids this card resolved directly during the current update pass.
  private _staticEntityReads: Set<string> = new Set();

  constructor() { }

  /**
   * Connect to template subscriptions - call this in connectedCallback
   */
  connect(): void {
    this._connected = true;
    // Restore any cached results
    this._templateResults.forEach((_, template) => {
      if (templateCache.has(template)) {
        this._templateResults.set(template, templateCache.get(template)!);
      }
    });
  }

  /**
   * Disconnect from all template subscriptions - call this in disconnectedCallback
   * Saves current results to cache for quick restore on reconnect
   */
  async disconnect(): Promise<void> {
    this._connected = false;
    await this._unsubscribeAll();
  }

  beginPass(): void {
    this._activeTemplates.clear();
    this._staticEntityReads.clear();
  }

  async reconcileTemplates(): Promise<void> {
    const unusedTemplates = new Set([
      ...this._unsubRenderTemplates.keys(),
      ...this._templateResults.keys(),
    ]);
    this._activeTemplates.forEach((template) => unusedTemplates.delete(template));
    await Promise.all(Array.from(unusedTemplates, (template) => this.unsubscribeFromTemplate(template)));
  }

  /**
   * Drops every live subscription, keeping the results in the shared cache so a
   * resubscribe can paint immediately. Leaves the connected flag alone: whether
   * the service should keep subscribing is the caller's decision, not a
   * consequence of tearing down the current set.
   */
  private async _unsubscribeAll(): Promise<void> {
    // Save current results to cache before dropping the subscriptions
    this._templateResults.forEach((result, template) => {
      templateCache.set(template, result);
    });

    for (const [, unsubPromise] of this._unsubRenderTemplates.entries()) {
      try {
        const unsub = await unsubPromise;
        unsub();
      } catch (err: any) {
        // Connection might already be closed, ignore these errors
        if (err.code !== 'not_found' && err.code !== 'template_error') {
          console.warn('[TimeFlow] Error unsubscribing from template:', err);
        }
      }
    }
    this._unsubRenderTemplates.clear();
  }

  /**
   * Subscribe to a template and get real-time updates
   * Uses WebSocket subscription - much more efficient than HTTP polling
   */
  private async _subscribeToTemplate(template: string): Promise<void> {
    const hass = this.card?.hass;

    if (!hass || !hass.connection || !this._connected) {
      return;
    }

    // Already subscribed to this template
    if (this._unsubRenderTemplates.has(template)) {
      return;
    }

    // Check cache first for immediate display
    if (templateCache.has(template)) {
      this._templateResults.set(template, templateCache.get(template)!);
    }

    try {
      const sub = subscribeRenderTemplate(
        hass.connection,
        (result: RenderTemplateResult) => {
          // Store the result and trigger card update
          this._templateResults.set(template, result);
          // Also update the cache for persistence
          templateCache.set(template, result);
          // Ask the card to re-resolve, not merely to repaint. A bare
          // requestUpdate() renders from the previous _resolvedConfig, so the
          // new template result would not reach the screen until something
          // else happened to trigger a recompute.
          const card = this.card as any;
          if (card?.requestRecompute) {
            card.requestRecompute();
          } else if (card?.requestUpdate) {
            card.requestUpdate();
          }
        },
        {
          template: template,
          variables: {
            user: hass.user?.name ?? 'User',
          },
          strict: true, // Fail on invalid templates
        }
      );

      this._unsubRenderTemplates.set(template, sub);
      await sub;
    } catch (err: any) {
      // Template subscription failed - use fallback value
      const fallback = this.extractFallbackFromTemplate(template);
      this._templateResults.set(template, {
        result: fallback,
        listeners: {
          all: false,
          domains: [],
          entities: [],
          time: false,
        },
      });
      // Remove the failed subscription attempt
      this._unsubRenderTemplates.delete(template);
    }
  }

  /**
   * Unsubscribe from a specific template
   */
  async unsubscribeFromTemplate(template: string): Promise<void> {
    const unsubPromise = this._unsubRenderTemplates.get(template);
    try {
      if (unsubPromise) {
        const unsub = await unsubPromise;
        unsub();
      }
    } catch (err: any) {
      if (err.code !== 'not_found' && err.code !== 'template_error') {
        console.warn('[TimeFlow] Error unsubscribing from template:', err);
      }
    } finally {
      this._templateResults.delete(template);
      this._unsubRenderTemplates.delete(template);
    }
  }

  /**
   * Evaluates a Home Assistant template using WebSocket subscription
   * Returns cached value immediately if available, subscribes for updates
   * 
   * @param {string} template - Template string to evaluate
   * @param {Object} hass - Home Assistant object (not used directly but kept for API compatibility)
   * @returns {Promise<*>} - Evaluated template result
   */
  async evaluateTemplate(template: string, hass: HomeAssistant | null): Promise<any> {
    if (!template) {
      return template;
    }

    this._activeTemplates.add(template);

    // Ensure we're subscribed to this template
    if (this._connected && this.card?.hass?.connection) {
      await this._subscribeToTemplate(template);
    }

    // Return cached result if available
    if (this._templateResults.has(template)) {
      return this._templateResults.get(template)!.result;
    }

    // Check global cache
    if (templateCache.has(template)) {
      const cached = templateCache.get(template)!;
      this._templateResults.set(template, cached);
      return cached.result;
    }

    // No cached result yet, return fallback
    return this.extractFallbackFromTemplate(template);
  }

  /**
   * Extracts fallback value from template expressions with 'or' operator
   * @param {string} template - Template string
   * @returns {string} - Extracted fallback value
   */
  extractFallbackFromTemplate(template: string): string {
    if (!template || typeof template !== 'string') {
      return template;
    }

    try {
      // Every pattern below reads a fallback out of a single Jinja *expression*.
      // Statement templates ({% if %}...{% endif %}) have no such trailing
      // fallback, and running the regexes over them can only produce a bogus
      // match, so bail out before they get the chance.
      if (template.includes('{%')) {
        return 'Unavailable';
      }

      // Remove the outer {{ }} to work with the inner expression
      const innerTemplate = template.replace(/^\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();

      // Look for patterns like "states('entity') or 'fallback'"
      const simpleOrPattern = /^(.+?)\s+or\s+['"`]([^'"`]+)['"`]$/;
      const simpleOrMatch = innerTemplate.match(simpleOrPattern);

      if (simpleOrMatch && simpleOrMatch[2]) {
        return simpleOrMatch[2];
      }

      // Look for chained or patterns like "states('entity1') or states('entity2') or 'fallback'"
      const chainedOrPattern = /^(.+?)\s+or\s+(.+?)\s+or\s+['"`]([^'"`]+)['"`]$/;
      const chainedMatch = innerTemplate.match(chainedOrPattern);

      if (chainedMatch && chainedMatch[3]) {
        return chainedMatch[3];
      }

      // Look for conditional patterns like "'value' if condition else 'fallback'"
      const conditionalPattern = /^['"`]([^'"`]+)['"`]\s+if\s+(.+?)\s+else\s+['"`]([^'"`]+)['"`]$/;
      const conditionalMatch = innerTemplate.match(conditionalPattern);

      if (conditionalMatch && conditionalMatch[3]) {
        return conditionalMatch[3];
      }

      // Look for reverse conditional patterns like "condition if test else 'fallback'"
      const reverseConditionalPattern = /^(.+?)\s+if\s+(.+?)\s+else\s+['"`]([^'"`]+)['"`]$/;
      const reverseMatch = innerTemplate.match(reverseConditionalPattern);

      if (reverseMatch && reverseMatch[3]) {
        return reverseMatch[3];
      }

      // If no fallback pattern found, return a helpful message
      return 'Unavailable';
    } catch (error) {
      return 'Template Error';
    }
  }

  /**
   * Detects if a value contains Home Assistant templates
   * @param {*} value - Value to check
   * @returns {boolean} - Whether the value is a template
   */
  isTemplate(value: any): boolean {
    if (typeof value !== 'string') return false;
    // Expression syntax: {{ ... }}
    if (value.includes('{{') && value.includes('}}')) return true;
    // Statement syntax: {% if %}...{% endif %}. HA renders these fine, and they
    // are the natural way to write a conditional colour or label, so a template
    // made only of statements must not be treated as a plain string.
    return value.includes('{%') && value.includes('%}');
  }

  /**
   * Validates template format to prevent bad API calls
   * @param {string} template - Template string to validate
   * @returns {boolean} - Whether template is valid
   */
  isValidTemplate(template: string): boolean {
    if (!template || typeof template !== 'string') return false;

    // Must look like a template at all - expression or statement syntax
    if (!this.isTemplate(template)) return false;

    // Check for balanced delimiters, in whichever syntax is used
    const openBraces = (template.match(/\{\{/g) || []).length;
    const closeBraces = (template.match(/\}\}/g) || []).length;
    if (openBraces !== closeBraces) return false;

    const openStatements = (template.match(/\{%/g) || []).length;
    const closeStatements = (template.match(/%\}/g) || []).length;
    if (openStatements !== closeStatements) return false;

    // Check for empty template
    const content = template.replace(/\{\{\s*/, '').replace(/\s*\}\}/, '').trim();
    if (!content) return false;

    return true;
  }

  /**
   * Resolves everything that does not need the template engine: an entity id
   * becomes its state, anything else passes through.
   *
   * Split out so callers can avoid an await per config key. Most keys on most
   * cards are plain strings, and awaiting each one turned a single pass into
   * a dozen microtask hops for no reason.
   *
   * @param {string} value - Value to resolve
   * @returns {string | undefined} - Resolved value
   */
  resolveStaticValue(value: string): string | undefined {
    if (!value) return undefined;

    const hass = this.card?.hass;
    if (typeof value === 'string' && value.includes('.') && hass && hass.states[value]) {
      const entity = hass.states[value];
      if (!entity) {
        return undefined;
      }
      this._staticEntityReads.add(value);
      return entity.state;
    }

    // An entity Home Assistant hasn't given the card yet is still watched, so
    // the card recomputes the moment it appears instead of waiting for a tick.
    if (hass && looksLikeEntityId(value)) {
      this._staticEntityReads.add(value);
    }

    return value;
  }

  /**
   * Every entity this card's values depend on, and whether that set can be
   * trusted to be complete.
   *
   * Templates report their own dependencies: Home Assistant returns a
   * `listeners` block with each render result, so the watch set is computed
   * server-side and is always correct. `all` or a domain-wide listener means
   * the template can be affected by entities we cannot enumerate, so callers
   * must fall back to updating on every state change.
   */
  getEntityDependencies(): { entities: string[]; watchAll: boolean } {
    const entities = new Set<string>(this._staticEntityReads);
    let watchAll = false;

    this._templateResults.forEach((result) => {
      const listeners = result?.listeners;
      if (!listeners) {
        watchAll = true;
        return;
      }
      if (listeners.all || (listeners.domains && listeners.domains.length > 0)) {
        watchAll = true;
      }
      if (Array.isArray(listeners.entities)) {
        listeners.entities.forEach((id) => entities.add(id));
      }
    });

    return { entities: Array.from(entities), watchAll };
  }

  /**
   * Enhanced value resolver that handles entities, templates, and plain strings
   * @param {*} value - Value to resolve
   * @returns {Promise<*>} - Resolved value
   */
  async resolveValue(value: string): Promise<string | undefined> {
    if (!value) return undefined;

    if (this.isTemplate(value)) {
      const hass = this.card?.hass || null;
      const result = await this.evaluateTemplate(value, hass);
      return result || undefined;
    }

    return this.resolveStaticValue(value);
  }

  /**
   * Clears template subscriptions and results
   * Note: With WebSocket subscriptions, this is less commonly needed
   * as the subscriptions auto-update when dependencies change
   */
  clearTemplateCache(): void {
    // Drop the subscriptions without disconnecting. setConfig() calls this on
    // every config change, and a card that is already on screen must keep
    // subscribing afterwards - going through disconnect() cleared the connected
    // flag and left the card with no live templates until it was re-attached.
    this._unsubscribeAll();
    this._templateResults.clear();
    this._staticEntityReads.clear();
  }

  /**
   * Checks if the current config contains any templates
   * @param {Object} config - Configuration object
   * @returns {boolean} - Whether config contains templates
   */
  hasTemplatesInConfig(config: any): boolean {
    if (!config) return false;

    // Check common template-enabled properties
    const templateProperties = [
      'target_date', 'creation_date', 'title', 'subtitle',
      'color', 'background_color', 'progress_color'
    ];

    return templateProperties.some(prop =>
      config[prop] && this.isTemplate(config[prop])
    );
  }

  /**
   * Escapes HTML special characters to prevent XSS and ensure proper display
   * @param {*} text - Text to escape
   * @returns {string} - Escaped text
   */
  escapeHtml(text: string): string {
    if (text == null || text === undefined) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}