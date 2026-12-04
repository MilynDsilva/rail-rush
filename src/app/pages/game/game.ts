import { DecimalPipe } from '@angular/common';
import { Component, HostListener, isDevMode, OnDestroy, computed, signal, viewChild } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { CamMode, RailViewer } from '../../components/rail-viewer/rail-viewer';
import { Sfx } from '../../core/audio';
import { Engine, Hud, MAX_NOTCH, MIN_NOTCH, RERAIL_COST } from '../../core/engine';
import { DIVERGE_LIMIT_KMH, LINE_LIMIT_KMH, OFFSET, buildRoute, poseAt } from '../../core/route';

const MAP = 200;

/** Rail Rush: full-screen, game-style 3D view with a collapsible HUD. */
@Component({
  selector: 'app-game',
  imports: [DecimalPipe, MatIconModule, RailViewer],
  templateUrl: './game.html',
  styleUrl: './game.scss',
})
export class Game implements OnDestroy {
  protected readonly viewer = viewChild(RailViewer);
  protected readonly engine = new Engine(buildRoute());
  protected readonly route = this.engine.route;
  private readonly sfx = new Sfx();
  protected readonly map = MAP;
  protected readonly lineLimit = LINE_LIMIT_KMH;
  protected readonly rerailCost = RERAIL_COST;
  protected readonly divergeLimit = DIVERGE_LIMIT_KMH;

  protected readonly hud = signal<Hud>(this.engine.hud());
  protected readonly cam = signal<CamMode>('chase');
  protected readonly night = signal(false);
  protected readonly statsOpen = signal(true);
  /** Phone / small-screen layout (portrait phones and landscape phones). */
  protected readonly compact = signal(false);
  private readonly mq = window.matchMedia('(max-width: 760px), (max-height: 520px)');
  private readonly onMq = () => this.compact.set(this.mq.matches);
  protected readonly mapOpen = signal(!window.matchMedia('(max-width: 760px), (max-height: 520px)').matches);
  protected readonly helpOpen = signal(false);
  protected readonly muted = signal(false);
  protected readonly hornOn = signal(false);
  protected readonly fullscreen = signal(!!document.fullscreenElement);
  protected readonly trains = signal<{ id: string; x: number; y: number; ang: number; player: boolean }[]>([]);
  protected readonly switchState = signal<Record<string, boolean>>({});

  protected readonly cams: { id: CamMode; icon: string; label: string; key: string }[] = [
    { id: 'chase', icon: 'videocam', label: 'Chase camera', key: '1' },
    { id: 'cab', icon: 'visibility', label: "Driver's cab", key: '2' },
    { id: 'drone', icon: 'flight', label: 'Drone', key: '3' },
    { id: 'orbit', icon: '3d_rotation', label: 'Free orbit', key: '4' },
  ];
  protected readonly notches = Array.from({ length: MAX_NOTCH - MIN_NOTCH + 1 }, (_, i) => MIN_NOTCH + i);

  protected readonly camIcon = computed(() => this.cams.find((c) => c.id === this.cam())!.icon);
  protected readonly ready = computed(() => this.viewer()?.ready() ?? false);
  protected readonly toasts = computed(() => {
    const h = this.hud();
    return this.engine.toasts.filter((t) => h.time - t.at < 4);
  });

  /** Minimap plan: decimated centre-line, station and junction markers. */
  protected readonly plan = (() => {
    const r = this.route;
    const { x0, x1, z0, z1 } = r.bounds;
    const span = Math.max(x1 - x0, z1 - z0) * 1.12;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const mx = (x: number) => MAP / 2 + ((x - cx) / span) * MAP;
    const mz = (z: number) => MAP / 2 + ((z - cz) / span) * MAP;
    let d = '';
    for (let i = 0; i < r.n; i += 8) d += `${i ? 'L' : 'M'}${mx(r.x[i]).toFixed(1)},${mz(r.z[i]).toFixed(1)}`;
    d += 'Z';
    const at = (s: number, off = 0) => {
      const p = poseAt(r, s);
      return { x: mx(p.x + p.rx * off), y: mz(p.z + p.rz * off) };
    };
    return {
      d,
      mx,
      mz,
      stations: r.stations.map((s) => ({ ...at(s.s, OFFSET[s.track] * 6), name: s.name, track: s.track, s: s.s })),
      junctions: r.crossovers.map((c) => ({ ...at(c.s0 + c.len / 2), id: c.id })),
    };
  })();

  protected readonly notchLabel = computed(() => label(this.hud().notch));
  protected readonly overLimit = computed(() => this.hud().speedKmh > this.hud().limitKmh + 2);
  /** Speed dial: arc fill and the limit tick (arc centre 50,50 r 42, 0…160 km/h). */
  protected readonly dial = computed(() => {
    const h = this.hud();
    const th = Math.PI * (1 - Math.min(1, h.limitKmh / 160));
    const c = Math.cos(th), s = Math.sin(th);
    return {
      fill: `${(Math.min(1, h.speedKmh / 160) * 132).toFixed(1)} 200`,
      lim: { x1: 50 + 35 * c, y1: 50 - 35 * s, x2: 50 + 49 * c, y2: 50 - 49 * s },
    };
  });

  private readonly onFs = () => this.fullscreen.set(!!document.fullscreenElement);

  constructor() {
    this.engine.events = {
      horn: (on) => this.sfx.horn(on),
      clack: () => this.sfx.clack(this.engine.player.v),
      click: () => this.sfx.click(),
      chime: () => this.sfx.chime(),
      crash: () => this.sfx.crash(),
      warn: () => this.sfx.warn(),
    };
    document.addEventListener('fullscreenchange', this.onFs);
    this.onMq();
    this.mq.addEventListener('change', this.onMq);
    if (isDevMode()) (window as unknown as { railRush: Engine }).railRush = this.engine; // console debugging
  }

  ngOnDestroy(): void {
    document.removeEventListener('fullscreenchange', this.onFs);
    this.mq.removeEventListener('change', this.onMq);
    this.sfx.dispose();
  }

  protected onTick(h: Hud): void {
    this.hud.set(h);
    this.sfx.engine(this.engine.notch, this.engine.player.v, h.phase === 'running');
    const r = this.route;
    const out: { id: string; x: number; y: number; ang: number; player: boolean }[] = [];
    for (const t of [this.engine.player, ...this.engine.ai]) {
      const s = t.sAt(t.d, r.length);
      const p = poseAt(r, s);
      const o = t.offsetAt(t.d) * 6;
      out.push({
        id: t.id,
        x: this.plan.mx(p.x + p.rx * o),
        y: this.plan.mz(p.z + p.rz * o),
        ang: (Math.atan2(p.tz, p.tx) * 180) / Math.PI,
        player: t === this.engine.player,
      });
    }
    this.trains.set(out);
    this.switchState.set(Object.fromEntries(this.engine.switches));
  }

  // ------------------------------------------------------------------ actions
  protected start(): void {
    this.sfx.unlock();
    this.helpOpen.set(false);
    this.engine.start();
    this.hud.set(this.engine.hud());
  }

  protected restart(): void {
    this.engine.reset();
    this.start();
  }

  protected rerail(): void {
    this.sfx.unlock();
    this.engine.rerail();
    this.hud.set(this.engine.hud());
  }

  protected togglePause(): void {
    this.sfx.unlock();
    if (this.engine.phase === 'ready') this.start();
    else if (this.engine.phase === 'over') this.rerail();
    else this.engine.togglePause();
    this.hud.set(this.engine.hud());
  }

  protected notch(delta: number): void {
    this.sfx.unlock();
    this.engine.setNotch(this.engine.notch + delta);
    this.hud.set(this.engine.hud());
  }

  protected setNotch(n: number): void {
    this.sfx.unlock();
    this.engine.setNotch(n);
    this.hud.set(this.engine.hud());
  }

  protected emergency(): void {
    this.engine.emergency();
    this.hud.set(this.engine.hud());
  }

  protected horn(on: boolean): void {
    this.sfx.unlock();
    this.hornOn.set(on);
    this.engine.setHorn(on);
  }

  protected toggleSwitch(): void {
    this.engine.toggleNextSwitch();
    this.hud.set(this.engine.hud());
  }

  protected setCam(m: CamMode): void {
    this.cam.set(m);
  }

  protected cycleCam(): void {
    const i = this.cams.findIndex((c) => c.id === this.cam());
    this.cam.set(this.cams[(i + 1) % this.cams.length].id);
  }

  protected toggleHeadlights(): void {
    this.engine.headlights = !this.engine.headlights;
    this.hud.set(this.engine.hud());
  }

  protected toggleMute(): void {
    this.muted.update((v) => !v);
    this.sfx.setMuted(this.muted());
  }

  protected snapshot(): void {
    this.viewer()?.snapshot();
  }

  protected toggleFullscreen(): void {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else document.documentElement.requestFullscreen().catch(() => undefined);
  }

  protected mapClick(e: MouseEvent): void {
    const b = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
    const px = ((e.clientX - b.left) / b.width) * MAP, py = ((e.clientY - b.top) / b.height) * MAP;
    const r = this.route;
    let best = 0, bd = Infinity;
    for (let i = 0; i < r.n; i += 4) {
      const d = (this.plan.mx(r.x[i]) - px) ** 2 + (this.plan.mz(r.z[i]) - py) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    this.cam.set('orbit');
    setTimeout(() => this.viewer()?.flyToChainage(best * r.step));
  }

  protected scrub(e: MouseEvent): void {
    const b = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.cam.set('orbit');
    const s = ((e.clientX - b.left) / b.width) * this.route.length;
    setTimeout(() => this.viewer()?.flyToChainage(s));
  }

  protected label(n: number): string {
    return label(n);
  }

  protected dist(m: number): string {
    return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
  }

  protected clock(t: number): string {
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return `${m}:${s.toString().padStart(2, '0')}`;
  }

  // ------------------------------------------------------------------ keyboard
  @HostListener('document:keydown', ['$event'])
  protected onKey(e: KeyboardEvent): void {
    if ((e.target as HTMLElement)?.closest?.('input, select, textarea')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'h') {
      e.preventDefault();
      if (!e.repeat) this.horn(true);
      return;
    }
    if (e.repeat && !['arrowup', 'arrowdown', 'w', 's'].includes(k)) return;
    const phase = this.engine.phase;
    const act: Record<string, () => void> = {
      w: () => this.notch(1),
      arrowup: () => this.notch(1),
      s: () => this.notch(-1),
      arrowdown: () => this.notch(-1),
      ' ': () => (phase === 'running' ? this.emergency() : this.togglePause()),
      enter: () => (phase === 'over' ? this.rerail() : phase !== 'running' ? this.start() : this.toggleSwitch()),
      j: () => this.toggleSwitch(),
      c: () => this.cycleCam(),
      '1': () => this.setCam('chase'),
      '2': () => this.setCam('cab'),
      '3': () => this.setCam('drone'),
      '4': () => this.setCam('orbit'),
      l: () => this.toggleHeadlights(),
      n: () => this.night.update((v) => !v),
      m: () => this.mapOpen.update((v) => !v),
      t: () => this.statsOpen.update((v) => !v),
      v: () => this.toggleMute(),
      p: () => this.togglePause(),
      r: () => (phase === 'over' || phase === 'paused' ? this.restart() : undefined),
      '?': () => this.helpOpen.update((v) => !v),
      escape: () => {
        if (this.helpOpen()) this.helpOpen.set(false);
        else if (phase === 'running') this.togglePause();
        else if (phase === 'paused') this.togglePause();
      },
    };
    // repeated arrow presses only step the controller every ~4th repeat
    if (e.repeat) {
      this.repeatCount = (this.repeatCount + 1) % 4;
      if (this.repeatCount) {
        e.preventDefault();
        return;
      }
    }
    const fn = act[k];
    if (fn) {
      e.preventDefault();
      this.sfx.unlock();
      fn();
    }
  }

  private repeatCount = 0;

  @HostListener('document:keyup', ['$event'])
  protected onKeyUp(e: KeyboardEvent): void {
    if (e.key.toLowerCase() === 'h') this.horn(false);
  }

  @HostListener('window:blur')
  protected onBlur(): void {
    this.horn(false);
  }
}

function label(n: number): string {
  if (n === 0) return 'N';
  if (n === MIN_NOTCH) return 'EB';
  return n > 0 ? `P${n}` : `B${-n}`;
}
