import {
  Crossover,
  DERAIL_KMH,
  DIVERGE_LIMIT_KMH,
  LINE_LIMIT_KMH,
  OFFSET,
  PLATFORM_LEN,
  Route,
  Station,
  TrackId,
  ahead,
  blendOffset,
  loopDiff,
  wrap,
} from './route';

export type VehicleKind = 'loco_passenger' | 'loco_freight' | 'coach' | 'wagon_hopper' | 'wagon_container';
export type GamePhase = 'ready' | 'running' | 'paused' | 'over';
export type Aspect = 'red' | 'green';
export type WreckKind = 'derail' | 'collision';
export const RERAIL_COST = 300;

/** Vehicle sizes; overwritten from the Blender kit's glTF extras when it loads. */
export const VEHICLE: Record<VehicleKind, { length: number; bogieX: number; label: string }> = {
  loco_passenger: { length: 19.96, bogieX: 5.1, label: 'Passenger locomotive' },
  loco_freight: { length: 20.96, bogieX: 5.6, label: 'Freight locomotive' },
  coach: { length: 22.96, bogieX: 7.4, label: 'Passenger coach' },
  wagon_hopper: { length: 14.96, bogieX: 4.6, label: 'Coal hopper' },
  wagon_container: { length: 14.96, bogieX: 4.6, label: 'Container flat' },
};

export const MAX_NOTCH = 8;
export const MIN_NOTCH = -5; // −1…−4 service brake, −5 emergency
const VMAX = 160 / 3.6;
const COLLIDE_GAP = 3.2; // lateral distance below which two vehicles overlap

export interface Car {
  kind: VehicleKind;
  length: number;
  bogieX: number;
  /** centre position relative to the head car's centre (≤ 0) */
  rel: number;
}

/** A lateral move between tracks, keyed by the train's own odometer. */
interface Shift {
  d0: number;
  len: number;
  from: number;
  to: number;
}

export class Train {
  readonly cars: Car[];
  /** odometer of the lead car's centre (m, monotonic) */
  d = 0;
  v = 0;
  track: TrackId;
  private shifts: Shift[] = [];
  readonly length: number;

  constructor(
    readonly id: string,
    readonly name: string,
    kinds: VehicleKind[],
    readonly startS: number,
    readonly startTrack: TrackId,
    readonly cruise = 0,
  ) {
    this.track = startTrack;
    let rel = 0;
    this.cars = kinds.map((k, i) => {
      const spec = VEHICLE[k];
      if (i > 0) rel -= spec.length / 2;
      const c: Car = { kind: k, length: spec.length, bogieX: spec.bogieX, rel };
      rel -= spec.length / 2;
      return c;
    });
    this.length = -rel + this.cars[0].length / 2;
  }

  /** Lap chainage of an odometer reading. */
  sAt(dq: number, L: number): number {
    return wrap(this.startS + dq, L);
  }

  offsetAt(dq: number): number {
    let off = OFFSET[this.startTrack];
    for (const e of this.shifts) {
      if (dq >= e.d0 + e.len) off = e.to;
      else if (dq > e.d0) return blendOffset(e.from, e.to, (dq - e.d0) / e.len);
      else break;
    }
    return off;
  }

  /** Move the train back along its own path (used to re-rail after a crash). */
  rewind(m: number): void {
    this.d -= m;
    this.shifts = this.shifts.filter((e) => e.d0 < this.d);
    this.track = this.offsetAt(this.d) < 0 ? 'A' : 'B';
  }

  shift(d0: number, len: number, to: TrackId): void {
    this.shifts.push({ d0, len, from: this.offsetAt(d0), to: OFFSET[to] });
    this.track = to;
  }

  /** True while any car is still between tracks. */
  crossing(): boolean {
    const tail = this.d - this.length;
    return this.shifts.some((e) => e.d0 + e.len > tail + this.cars[0].length / 2 && e.d0 < this.d + 1);
  }

  /** Forget shifts the whole train has cleared (keeps the base offset correct). */
  prune(): void {
    const tail = this.d - this.length - 10;
    while (this.shifts.length && this.shifts[0].d0 + this.shifts[0].len < tail) {
      const e = this.shifts.shift()!;
      (this as { startTrack: TrackId }).startTrack = e.to === OFFSET.A ? 'A' : 'B';
    }
  }

  frontD(): number {
    return this.d + this.cars[0].length / 2;
  }
}

export interface Toast {
  id: number;
  text: string;
  kind: 'info' | 'good' | 'warn' | 'bad';
  at: number;
}

export interface Hud {
  phase: GamePhase;
  speedKmh: number;
  notch: number;
  limitKmh: number;
  track: TrackId;
  crossing: boolean;
  s: number;
  pct: number;
  lap: number;
  odoKm: number;
  time: number;
  score: number;
  stops: number;
  missed: number;
  nextSwitch: { id: string; site: string; dist: number; diverge: boolean; to: TrackId } | null;
  nextStation: { name: string; dist: number; track: TrackId } | null;
  nextSignal: { dist: number; aspect: Aspect; track: TrackId } | null;
  trainAhead: { name: string; dist: number } | null;
  boarding: number; // 0..1 while stopped at a platform
  over: { title: string; reason: string; tip: string; kind: WreckKind } | null;
  /** set while a crossover is set for the player and the train is too fast for it */
  slowDown: { dist: number; limit: number } | null;
  headlights: boolean;
}

export interface EngineEvents {
  horn?: (on: boolean) => void;
  clack?: () => void;
  click?: () => void;
  chime?: () => void;
  crash?: () => void;
  warn?: () => void;
}

/** Game simulation; framework-free so the viewer can step it inside its render loop. */
export class Engine {
  phase: GamePhase = 'ready';
  player!: Train;
  ai: Train[] = [];
  notch = 0;
  horn = false;
  headlights = true;
  /** crossover id -> diverge */
  readonly switches = new Map<string, boolean>();
  readonly aspects = new Map<string, Aspect>();
  score = 0;
  stops = 0;
  missed = 0;
  time = 0;
  toasts: Toast[] = [];
  over: Hud['over'] = null;
  events: EngineEvents = {};
  /** set when the player hits something: world shake amount */
  shake = 0;

  private toastId = 0;
  private stationPass = new Map<string, number>();
  private boardT = 0;
  private boardStation: Station | null = null;
  private lastClackD = 0;
  private overspeedT = 0;
  private warnedAhead = false;
  private distScore = 0;
  private springs: { id: string; clearD: number }[] = [];
  private lastOverspeedToast = -10;

  constructor(readonly route: Route) {
    this.reset();
  }

  reset(): void {
    const L = this.route.length;
    this.player = new Train('P', 'Rail Rush Express', ['loco_passenger', 'coach', 'coach', 'coach'], 160, 'A');
    this.ai = [
      new Train('F1', 'Freight 7041', ['loco_freight', 'wagon_hopper', 'wagon_container', 'wagon_hopper', 'wagon_container', 'wagon_hopper', 'wagon_container'], wrap(1500, L), 'B', 15),
      new Train('F2', 'Freight 2290', ['loco_freight', 'wagon_container', 'wagon_container', 'wagon_hopper', 'wagon_hopper', 'wagon_container'], wrap(L / 2 + 1200, L), 'A', 11),
    ];
    for (const t of this.ai) t.v = t.cruise;
    this.route.crossovers.forEach((c) => this.switches.set(c.id, false));
    this.route.signals.forEach((s) => this.aspects.set(s.id, 'green'));
    this.notch = 0;
    this.horn = false;
    this.score = 0;
    this.stops = 0;
    this.missed = 0;
    this.time = 0;
    this.toasts = [];
    this.over = null;
    this.shake = 0;
    this.stationPass.clear();
    this.boardT = 0;
    this.boardStation = null;
    this.lastClackD = 0;
    this.overspeedT = 0;
    this.distScore = 0;
    this.springs = [];
    this.lastOverspeedToast = -10;
    this.warnedAhead = false;
    this.phase = 'ready';
    // stations already behind the start are "handled" for this pass
    for (const st of this.route.stations) this.stationPass.set(st.id, this.passIndex(st));
    this.updateSignals();
  }

  start(): void {
    if (this.phase === 'ready' || this.phase === 'paused') this.phase = 'running';
    else if (this.phase === 'over') {
      this.reset();
      this.phase = 'running';
    }
  }

  togglePause(): void {
    if (this.phase === 'running') this.phase = 'paused';
    else if (this.phase === 'paused') this.phase = 'running';
  }

  setNotch(n: number): void {
    const v = Math.max(MIN_NOTCH, Math.min(MAX_NOTCH, Math.round(n)));
    if (v !== this.notch) {
      this.notch = v;
      this.events.click?.();
    }
  }

  emergency(): void {
    this.setNotch(MIN_NOTCH);
    this.toast('Emergency brake', 'warn');
  }

  setHorn(on: boolean): void {
    if (on === this.horn) return;
    this.horn = on;
    this.events.horn?.(on);
  }

  /** The next crossover the player can take (on the track the head is heading for). */
  nextCrossover(maxDist = 2500): { c: Crossover; dist: number } | null {
    const L = this.route.length;
    const s = this.player.sAt(this.player.d, L);
    let best: { c: Crossover; dist: number } | null = null;
    for (const c of this.route.crossovers) {
      if (c.from !== this.player.track) continue;
      const dist = ahead(s, c.s0, L);
      if (dist > maxDist || dist < 0.5) continue;
      if (!best || dist < best.dist) best = { c, dist };
    }
    return best;
  }

  toggleNextSwitch(): void {
    const n = this.nextCrossover();
    if (!n) {
      this.toast('No junction ahead on this track', 'info');
      return;
    }
    const v = !this.switches.get(n.c.id);
    this.switches.set(n.c.id, v);
    this.events.click?.();
    this.toast(
      v ? `${this.route.sites[n.c.site].name}: set to cross over to Track ${n.c.to}` : `${this.route.sites[n.c.site].name}: set straight`,
      v ? 'good' : 'info',
    );
  }

  toggleSwitch(id: string): void {
    this.switches.set(id, !this.switches.get(id));
    this.events.click?.();
  }

  toast(text: string, kind: Toast['kind'] = 'info'): void {
    this.toasts = [...this.toasts.slice(-3), { id: ++this.toastId, text, kind, at: this.time }];
  }

  step(dt: number): void {
    if (this.phase !== 'running') {
      this.shake = Math.max(0, this.shake - dt * 2);
      return;
    }
    dt = Math.min(dt, 0.1);
    this.time += dt;
    this.shake = Math.max(0, this.shake - dt * 2);
    const L = this.route.length;
    const p = this.player;

    // ---------------------------------------------------------------- player physics
    const v = p.v;
    let acc = -(0.004 + 0.00012 * v * v); // rolling + air resistance
    if (this.notch > 0) acc += (this.notch / MAX_NOTCH) * 0.75 * Math.max(0, 1 - v / VMAX) + 0.05 * (this.notch / MAX_NOTCH);
    else if (this.notch < 0) acc -= this.notch === MIN_NOTCH ? 1.5 : (-this.notch / 4) * 1.0;
    p.v = Math.max(0, v + acc * dt);
    const s0 = p.sAt(p.d, L);
    p.d += p.v * dt;
    const s1 = p.sAt(p.d, L);
    this.distScore += p.v * dt;
    if (this.distScore >= 10) {
      this.score += Math.floor(this.distScore / 10);
      this.distScore %= 10;
    }

    // crossovers entered this frame
    for (const c of this.route.crossovers) {
      if (c.from !== p.track) continue;
      if (!passed(s0, s1, c.s0, L)) continue;
      if (this.switches.get(c.id)) {
        const kmh = p.v * 3.6;
        if (kmh > DERAIL_KMH) {
          this.gameOver(
            'derail',
            'Derailed!',
            `You took the ${this.route.sites[c.site].name} crossover at ${kmh.toFixed(0)} km/h — the limit through a crossover is ${DIVERGE_LIMIT_KMH} km/h.`,
            `After setting a junction with J, brake (S) to ${DIVERGE_LIMIT_KMH} km/h or less before you reach it — the orange "Slow down" banner warns you in time.`,
          );
          return;
        }
        if (kmh > DIVERGE_LIMIT_KMH + 5) {
          this.score = Math.max(0, this.score - 100);
          this.toast(`Too fast through the crossover (${kmh.toFixed(0)} km/h) −100`, 'bad');
          this.events.warn?.();
        }
        p.shift(p.d - wrap(s1 - c.s0, L), c.len, c.to);
        this.toast(`Crossing to Track ${c.to}`, 'info');
        // spring the switch back to straight once the whole train has cleared it
        this.springs.push({ id: c.id, clearD: p.d + p.length + c.len });
      }
    }
    p.prune();
    this.springs = this.springs.filter((x) => {
      if (p.d < x.clearD) return true;
      this.switches.set(x.id, false);
      return false;
    });

    // rail-joint clack every 25 m
    if (p.d - this.lastClackD > 25) {
      this.lastClackD = p.d;
      if (p.v > 2) this.events.clack?.();
    }

    // ---------------------------------------------------------------- AI trains
    for (const t of this.ai) {
      const gap = this.gapAhead(t, [p]);
      let target = t.cruise;
      if (gap < 320) target = Math.max(0, Math.min(t.cruise, ((gap - 45) / 260) * t.cruise));
      const a = target > t.v ? 0.35 : -0.9;
      t.v = Math.max(0, a > 0 ? Math.min(target, t.v + a * dt) : Math.max(target, t.v + a * dt));
      t.d += t.v * dt;
    }

    // ---------------------------------------------------------------- collisions
    for (const t of this.ai) {
      if (this.collides(p, t)) {
        this.events.crash?.();
        this.gameOver(
          'collision',
          'Collision!',
          `You ran into ${t.name} on Track ${t.track} at ${(p.v * 3.6).toFixed(0)} km/h.`,
          'When the "train ahead" banner appears, set the next junction (J) to switch to the other track, or brake (S) and stay behind it. A red signal means a train is in the next section.',
        );
        return;
      }
    }

    // ---------------------------------------------------------------- overspeed
    const lim = this.limitKmh();
    if (p.v * 3.6 > lim + 5) {
      this.overspeedT += dt;
      if (this.overspeedT > 1) {
        this.overspeedT = 0;
        this.score = Math.max(0, this.score - 10);
        if (this.time - this.lastOverspeedToast > 3) {
          this.lastOverspeedToast = this.time;
          this.toast(`Overspeed! Limit ${lim} km/h −10/s`, 'bad');
          this.events.warn?.();
        }
      }
    } else this.overspeedT = 0;

    // ---------------------------------------------------------------- train ahead warning
    const ga = this.gapAhead(p, this.ai);
    if (ga < 350 && !this.warnedAhead) {
      this.warnedAhead = true;
      this.toast(`Train ahead on Track ${p.track}! ${ga.toFixed(0)} m`, 'bad');
      this.events.warn?.();
    } else if (ga > 500) this.warnedAhead = false;

    // ---------------------------------------------------------------- stations
    this.updateStations(dt);
    this.updateSignals();
  }

  /** Put the train back on the rails a little way back, stopped, keeping score and stops. */
  rerail(): void {
    if (this.phase !== 'over' || !this.over) return;
    const kind = this.over.kind;
    this.player.rewind(kind === 'derail' ? 180 : 280);
    this.player.v = 0;
    this.notch = 0;
    this.route.crossovers.forEach((c) => this.switches.set(c.id, false));
    this.springs = [];
    this.boardT = 0;
    this.score = Math.max(0, this.score - RERAIL_COST);
    this.over = null;
    this.shake = 0;
    this.warnedAhead = false;
    this.phase = 'running';
    this.toast(`Back on the rails −${RERAIL_COST} · junctions reset to straight`, 'warn');
  }

  /** Crossover set for the player within 600 m while faster than the crossover limit. */
  private slowDownAhead(): Hud['slowDown'] {
    const n = this.nextCrossover(600);
    if (!n || !this.switches.get(n.c.id)) return null;
    return this.player.v * 3.6 > DIVERGE_LIMIT_KMH ? { dist: n.dist, limit: DIVERGE_LIMIT_KMH } : null;
  }

  // ---------------------------------------------------------------- queries
  limitKmh(): number {
    const p = this.player;
    return p.crossing() ? DIVERGE_LIMIT_KMH : LINE_LIMIT_KMH;
  }

  /** Clear distance from t's front to the nearest vehicle of `others` ahead on the same line. */
  gapAhead(t: Train, others: Train[], max = 2000): number {
    return this.nearestAhead(t, others, max).dist;
  }

  /** Like gapAhead, also naming the train found. Beyond its front, t is assumed to stay on t.track. */
  nearestAhead(t: Train, others: Train[], max = 2000): { dist: number; train: Train | null } {
    const L = this.route.length;
    const fs = t.sAt(t.frontD(), L);
    const myOff = OFFSET[t.track];
    let best = { dist: Infinity, train: null as Train | null };
    for (const o of others) {
      for (const c of o.cars) {
        const cd = o.d + c.rel;
        if (Math.abs(o.offsetAt(cd) - myOff) > COLLIDE_GAP) continue;
        const rear = ahead(fs, o.sAt(cd - c.length / 2, L), L);
        if (rear < max && rear < best.dist) best = { dist: rear, train: o };
      }
    }
    return best;
  }

  private collides(a: Train, b: Train): boolean {
    const L = this.route.length;
    for (const ca of a.cars) {
      const da = a.d + ca.rel;
      const sa = a.sAt(da, L);
      const oa = a.offsetAt(da);
      for (const cb of b.cars) {
        const db = b.d + cb.rel;
        const ds = Math.abs(loopDiff(sa, b.sAt(db, L), L));
        if (ds > (ca.length + cb.length) / 2 - 0.4) continue;
        if (Math.abs(oa - b.offsetAt(db)) < COLLIDE_GAP) return true;
      }
    }
    return false;
  }

  private passIndex(st: Station): number {
    const abs = this.player.startS + this.player.d;
    return Math.floor((abs - (st.s + PLATFORM_LEN / 2)) / this.route.length);
  }

  private updateStations(dt: number): void {
    const L = this.route.length;
    const p = this.player;
    // missed stations: head has gone past the platform end of a pass we did not handle
    for (const st of this.route.stations) {
      const pass = this.passIndex(st);
      const handled = this.stationPass.get(st.id) ?? -1;
      if (pass > handled) {
        this.stationPass.set(st.id, pass);
        if (this.boardStation?.id !== st.id) {
          this.missed++;
          this.score = Math.max(0, this.score - 100);
          this.toast(`Missed ${st.name} −100`, 'bad');
        }
        if (this.boardStation?.id === st.id) this.boardStation = null;
      }
    }
    // boarding: whole train alongside the platform, on the platform track, stopped
    if (p.v < 0.3) {
      const st = this.route.stations.find((x) => {
        const half = PLATFORM_LEN / 2;
        const head = loopDiff(x.s, p.sAt(p.frontD(), L), L);
        const tail = loopDiff(x.s, p.sAt(p.frontD() - p.length, L), L);
        return head <= half && tail >= -half && head > tail && Math.abs(p.offsetAt(p.d) - OFFSET[x.track]) < 0.5;
      });
      if (st && this.boardStation?.id !== st.id) {
        this.boardT += dt;
        if (this.boardT >= 4) {
          this.boardT = 0;
          this.boardStation = st;
          this.stops++;
          const centre = loopDiff(st.s, p.sAt(p.frontD() - p.length / 2, L), L);
          const bonus = 500 + Math.round(Math.max(0, 1 - Math.abs(centre) / 30) * 250);
          this.score += bonus;
          this.toast(`${st.name}: passengers boarded +${bonus}`, 'good');
          this.events.chime?.();
        }
      } else if (!st) this.boardT = 0;
    } else {
      if (this.boardT > 0) this.toast('Departed before boarding finished', 'warn');
      this.boardT = 0;
    }
  }

  private updateSignals(): void {
    const L = this.route.length;
    for (const sg of this.route.signals) {
      let red = false;
      for (const t of this.ai) {
        for (const c of t.cars) {
          const d = t.d + c.rel;
          if (Math.abs(t.offsetAt(d) - OFFSET[sg.track]) > COLLIDE_GAP) continue;
          const a = ahead(sg.s, t.sAt(d, L), L);
          if (a < sg.block || a > L - 30) {
            red = true;
            break;
          }
        }
        if (red) break;
      }
      this.aspects.set(sg.id, red ? 'red' : 'green');
    }
  }

  private gameOver(kind: WreckKind, title: string, reason: string, tip: string): void {
    this.phase = 'over';
    this.over = { title, reason, tip, kind };
    this.shake = 1;
    this.player.v = 0;
    this.notch = 0;
    this.setHorn(false);
  }

  hud(): Hud {
    const L = this.route.length;
    const p = this.player;
    const s = p.sAt(p.d, L);
    const nx = this.nextCrossover();
    let st: Hud['nextStation'] = null;
    for (const x of this.route.stations) {
      const dist = ahead(s, x.s, L);
      if (!st || dist < st.dist) st = { name: x.name, dist, track: x.track };
    }
    let sig: Hud['nextSignal'] = null;
    for (const x of this.route.signals) {
      if (x.track !== p.track) continue;
      const dist = ahead(s, x.s, L);
      if (!sig || dist < sig.dist) sig = { dist, aspect: this.aspects.get(x.id) ?? 'green', track: x.track };
    }
    const na = this.nearestAhead(p, this.ai, 1500);
    const ahd: Hud['trainAhead'] = na.train ? { name: na.train.name, dist: na.dist } : null;
    return {
      phase: this.phase,
      speedKmh: p.v * 3.6,
      notch: this.notch,
      limitKmh: this.limitKmh(),
      track: p.track,
      crossing: p.crossing(),
      s,
      pct: (s / L) * 100,
      lap: Math.floor((p.startS + p.d) / L) + 1,
      odoKm: p.d / 1000,
      time: this.time,
      score: this.score,
      stops: this.stops,
      missed: this.missed,
      nextSwitch: nx
        ? { id: nx.c.id, site: this.route.sites[nx.c.site].name, dist: nx.dist, diverge: !!this.switches.get(nx.c.id), to: nx.c.to }
        : null,
      nextStation: st,
      nextSignal: sig,
      trainAhead: ahd,
      boarding: p.v < 0.3 ? Math.min(1, this.boardT / 4) : 0,
      slowDown: this.phase === 'running' ? this.slowDownAhead() : null,
      over: this.over,
      headlights: this.headlights,
    };
  }
}

/** Did the chainage move from a to b pass point x (forward travel, wrapping)? */
function passed(a: number, b: number, x: number, L: number): boolean {
  const moved = wrap(b - a, L);
  const toX = wrap(x - a, L);
  return moved > 0 && moved < L / 2 && toX > 0 && toX <= moved;
}

