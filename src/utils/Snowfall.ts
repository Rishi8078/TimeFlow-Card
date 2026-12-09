/**
 * Falling snow that piles up along the bottom of a card (snow: true).
 *
 * One canvas laid over the ha-card, which ignores the pointer so taps reach
 * the card underneath. The pile is a height per narrow column: a landing flake
 * raises its column and, by less, the two beside it; steep steps slide
 * downhill so it forms soft drifts; and every column slowly melts, so the
 * drift settles at a few pixels instead of burying the card.
 *
 * Some flakes are drawn as spinning crystals (SnowCrystals.ts) and the rest as
 * small dots, which gives the snow some depth.
 *
 * Nothing runs while the card is off screen or the tab is hidden. With reduced
 * motion the snow is drawn once, standing still.
 */
import { CRYSTAL_RADIUS, SNOW_CRYSTALS } from './SnowCrystals';

const COLUMN = 3;        // px of width per pile column
const PILE_MAX = 12;     // px, the tallest a drift may get
const MELT = 0.0125;     // share of a column's height lost per second
const CRYSTAL_SHARE = 0.45;

// Built on first use: Path2D only exists in a browser.
let crystalPaths: Path2D[] | null = null;

interface Flake {
  x: number;
  y: number;
  r: number;
  vy: number;
  sway: number;
  phase: number;
  /** Index into SNOW_CRYSTALS, or -1 for a plain dot. */
  crystal: number;
  /** Crystal radius in px. */
  size: number;
  angle: number;
  /** Radians per second: about one turn on the way down, either way round. */
  spin: number;
}

/** True for a background bright enough that white snow would vanish on it. */
function isLight(color: string): boolean {
  const [r, g, b, a = 1] = (color.match(/[\d.]+/g) || []).map(Number);
  if (r === undefined || a === 0) return false;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.6;
}

export class Snowfall {
  readonly host: HTMLElement;
  private canvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d');
  private flakes: Flake[] = [];
  private pile = new Float32Array(0);
  private w = 0;
  private h = 0;
  private frame = 0;
  private last = 0;
  private visible = true;
  private color: string;
  private still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  private resize = new ResizeObserver(() => this.fit());
  private seen = new IntersectionObserver(([entry]) => {
    this.visible = entry.isIntersecting;
    this.schedule();
  });
  private onVisibility = (): void => this.schedule();

  constructor(host: HTMLElement) {
    this.host = host;
    this.canvas.className = 'timeflow-snow';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.color = isLight(getComputedStyle(host).backgroundColor) ? '#b9cfe4' : '#ffffff';
    host.appendChild(this.canvas);
    this.resize.observe(host);
    this.seen.observe(host);
    document.addEventListener('visibilitychange', this.onVisibility);
  }

  stop(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.resize.disconnect();
    this.seen.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.canvas.remove();
  }

  private fit(): void {
    if (!this.ctx) return;
    const { width, height } = this.host.getBoundingClientRect();
    if (width === this.w && height === this.h) return;
    this.w = width;
    this.h = height;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Keep the drift through a resize: copy what still fits.
    const columns = Math.ceil(width / COLUMN) + 1;
    if (columns !== this.pile.length) {
      const next = new Float32Array(columns);
      next.set(this.pile.subarray(0, columns));
      this.pile = next;
    }
    if (this.still) {
      this.pile.forEach((_, i) => { this.pile[i] = 5 + 2 * Math.sin(i / 7); });
    }

    const count = Math.round(Math.min(45, Math.max(6, (width * height) / 4400)));
    while (this.flakes.length < count) this.flakes.push(this.spawn(true));
    this.flakes.length = count;

    this.draw();
    this.schedule();
  }

  private spawn(anywhere: boolean): Flake {
    const r = 1 + Math.random() * 2;
    return {
      x: Math.random() * this.w,
      y: anywhere ? Math.random() * this.h : -r,
      r,
      vy: 14 + r * 10 + Math.random() * 8,
      sway: 6 + Math.random() * 10,
      phase: Math.random() * Math.PI * 2,
      crystal: Math.random() < CRYSTAL_SHARE ? Math.floor(Math.random() * SNOW_CRYSTALS.length) : -1,
      // Scaled to the card: up to 9px on a tall card, about 5px on a short one.
      size: Math.min(9, Math.max(4, this.h * 0.07)) * (0.5 + Math.random() * 0.5),
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() < 0.5 ? -1 : 1) * (1.1 + Math.random() * 0.5),
    };
  }

  private schedule(): void {
    const run = this.visible && !document.hidden && !this.still && this.w > 0;
    if (run && !this.frame) {
      this.last = performance.now();
      this.frame = requestAnimationFrame(this.tick);
    } else if (!run && this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  private tick = (now: number): void => {
    // Capped so a frame after a long stall doesn't throw every flake at once.
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.step(dt);
    this.draw();
    this.frame = requestAnimationFrame(this.tick);
  };

  private step(dt: number): void {
    const pile = this.pile;
    const last = pile.length - 1;

    for (const f of this.flakes) {
      f.phase += dt;
      f.angle += f.spin * dt;
      f.y += f.vy * dt;
      const x = f.x + Math.sin(f.phase) * f.sway;
      const col = Math.max(0, Math.min(last, Math.round(x / COLUMN)));
      if (f.y + f.r >= this.h - pile[col]) {
        const add = f.r * 0.9;
        pile[col] = Math.min(PILE_MAX, pile[col] + add);
        if (col > 0) pile[col - 1] = Math.min(PILE_MAX, pile[col - 1] + add / 2);
        if (col < last) pile[col + 1] = Math.min(PILE_MAX, pile[col + 1] + add / 2);
        Object.assign(f, this.spawn(false));
      }
    }

    for (let i = 1; i <= last; i++) {
      const diff = pile[i] - pile[i - 1];
      if (Math.abs(diff) > 0.6) {
        pile[i] -= diff / 3;
        pile[i - 1] += diff / 3;
      }
    }
    for (let i = 0; i <= last; i++) pile[i] -= pile[i] * MELT * dt;
  }

  private draw(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const { w, h, pile } = this;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = this.color;

    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    // Curves through the midpoints between columns, so the top of the drift
    // is soft rather than a row of steps.
    ctx.moveTo(0, h);
    ctx.lineTo(0, h - pile[0]);
    for (let i = 1; i < pile.length; i++) {
      const midX = (i - 0.5) * COLUMN;
      const midY = h - (pile[i - 1] + pile[i]) / 2;
      ctx.quadraticCurveTo((i - 1) * COLUMN, h - pile[i - 1], midX, midY);
    }
    ctx.lineTo(w, h - pile[pile.length - 1]);
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = 0.8;
    ctx.beginPath();
    for (const f of this.flakes) {
      if (f.crystal >= 0) continue;
      const x = f.x + Math.sin(f.phase) * f.sway;
      ctx.moveTo(x + f.r, f.y);
      ctx.arc(x, f.y, f.r, 0, Math.PI * 2);
    }
    ctx.fill();

    crystalPaths ??= SNOW_CRYSTALS.map((d) => new Path2D(d));
    ctx.globalAlpha = 0.95;
    for (const f of this.flakes) {
      if (f.crystal < 0) continue;
      const scale = f.size / CRYSTAL_RADIUS;
      ctx.save();
      ctx.translate(f.x + Math.sin(f.phase) * f.sway, f.y);
      ctx.rotate(f.angle);
      ctx.scale(scale, scale);
      ctx.fill(crystalPaths[f.crystal]);
      ctx.restore();
    }
  }
}
