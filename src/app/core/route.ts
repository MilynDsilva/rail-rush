/**
 * Rail Rush route: a closed double-track loop built from straights and constant-radius arcs.
 *
 * Coordinates (three.js, metres): ground plane is x/z, y up, rail top at y = 0.
 * Heading θ gives tangent t = (cos θ, 0, sin θ) and right vector r = (-sin θ, 0, cos θ).
 * Both tracks share the centre-line chainage s; a track is a lateral offset along r:
 * Track A runs on the left (offset −2.25 m), Track B on the right (+2.25 m).
 */
export type TrackId = 'A' | 'B';

export const TRACK_SPACING = 4.5;
export const OFFSET: Record<TrackId, number> = { A: -TRACK_SPACING / 2, B: TRACK_SPACING / 2 };
export const otherTrack = (t: TrackId): TrackId => (t === 'A' ? 'B' : 'A');

export const CROSSOVER_LEN = 70;
export const PLATFORM_LEN = 120;
export const LINE_LIMIT_KMH = 120;
export const DIVERGE_LIMIT_KMH = 60;
export const DERAIL_KMH = 95;

type Seg = { kind: 'S'; len: number } | { kind: 'A'; r: number; deg: number }; // deg > 0 = left turn

/** Half of the loop; it turns 180° so repeating it closes the loop exactly. */
const HALF: Seg[] = [
  { kind: 'S', len: 700 },
  { kind: 'A', r: 450, deg: 70 },
  { kind: 'S', len: 200 },
  { kind: 'A', r: 300, deg: -40 },
  { kind: 'S', len: 150 },
  { kind: 'A', r: 400, deg: 90 },
  { kind: 'S', len: 300 },
  { kind: 'A', r: 350, deg: 60 },
  { kind: 'S', len: 250 },
];

export interface Crossover {
  id: string;
  site: number;
  from: TrackId;
  to: TrackId;
  s0: number;
  len: number;
}

export interface Site {
  id: number;
  name: string;
  s: number;
  crossovers: Crossover[];
}

export interface Station {
  id: string;
  name: string;
  s: number;
  track: TrackId;
}

export interface Signal {
  id: string;
  site: number;
  track: TrackId;
  s: number;
  /** block protected by the signal: [s, s + block] */
  block: number;
}

export interface Route {
  length: number;
  n: number;
  step: number;
  x: Float64Array;
  z: Float64Array;
  th: Float64Array;
  curv: Float64Array;
  sites: Site[];
  crossovers: Crossover[];
  stations: Station[];
  signals: Signal[];
  bounds: { x0: number; x1: number; z0: number; z1: number };
}

export interface Pose {
  x: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
}

export const wrap = (s: number, L: number) => ((s % L) + L) % L;
/** Signed shortest distance b − a along a loop of length L, in (−L/2, L/2]. */
export const loopDiff = (a: number, b: number, L: number) => {
  let d = wrap(b - a, L);
  if (d > L / 2) d -= L;
  return d;
};
/** Distance ahead from a to b along the direction of travel, in [0, L). */
export const ahead = (a: number, b: number, L: number) => wrap(b - a, L);

const smooth = (u: number) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));

/** Lateral offset of a crossover's centre-line at chainage s (s0..s0+len). */
export function crossoverOffset(c: Crossover, s: number, L: number): number {
  const u = ahead(c.s0, s, L) / c.len;
  return OFFSET[c.from] + (OFFSET[c.to] - OFFSET[c.from]) * smooth(Math.min(1, u));
}

export const blendOffset = (from: number, to: number, u: number) => from + (to - from) * smooth(u);

export function buildRoute(): Route {
  const segs = [...HALF, ...HALF];
  const lens = segs.map((g) => (g.kind === 'S' ? g.len : (g.r * Math.abs(g.deg) * Math.PI) / 180));
  const length = lens.reduce((a, b) => a + b, 0);
  const n = Math.ceil(length);
  const step = length / n;
  const x = new Float64Array(n);
  const z = new Float64Array(n);
  const th = new Float64Array(n);
  const curv = new Float64Array(n);

  // segment start states
  const st: { s: number; x: number; z: number; th: number }[] = [];
  let sx = 0, sz = 0, sth = 0, ss = 0;
  for (let i = 0; i < segs.length; i++) {
    st.push({ s: ss, x: sx, z: sz, th: sth });
    const e = evalSeg(segs[i], sx, sz, sth, lens[i]);
    sx = e.x; sz = e.z; sth = e.th; ss += lens[i];
  }
  let k = 0;
  for (let i = 0; i < n; i++) {
    const s = i * step;
    while (k < segs.length - 1 && s >= st[k + 1].s) k++;
    const e = evalSeg(segs[k], st[k].x, st[k].z, st[k].th, s - st[k].s);
    x[i] = e.x; z[i] = e.z; th[i] = e.th;
    const g = segs[k];
    curv[i] = g.kind === 'S' ? 0 : Math.sign(g.deg) / g.r;
  }
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    x0 = Math.min(x0, x[i]); x1 = Math.max(x1, x[i]);
    z0 = Math.min(z0, z[i]); z1 = Math.max(z1, z[i]);
  }

  const H = length / 2;
  const stations: Station[] = [
    { id: 'maple', name: 'Maple Junction', s: 350, track: 'A' },
    { id: 'cedar', name: 'Cedar Falls', s: 2587, track: 'B' },
    { id: 'harbor', name: 'Harbor Point', s: H + 350, track: 'B' },
    { id: 'river', name: 'Riverside', s: H + 2587, track: 'A' },
  ];

  const siteAt = [1000, 1950, 3130, H + 950, H + 1900, H + 2950];
  const names = ['North Fork', 'Pine Cut', 'Mill Lane', 'Lake Bend', 'Quarry Yard', 'West Gate'];
  const sites: Site[] = [];
  const crossovers: Crossover[] = [];
  const signals: Signal[] = [];
  siteAt.forEach((s, i) => {
    const order: [TrackId, TrackId][] = i % 2 ? [['B', 'A'], ['A', 'B']] : [['A', 'B'], ['B', 'A']];
    const cs = order.map(([from, to], j) => ({
      id: `X${i + 1}${from}${to}`,
      site: i,
      from,
      to,
      s0: wrap(s + j * (CROSSOVER_LEN + 40), length),
      len: CROSSOVER_LEN,
    }));
    crossovers.push(...cs);
    sites.push({ id: i, name: names[i], s, crossovers: cs });
    for (const t of ['A', 'B'] as TrackId[]) {
      signals.push({ id: `S${i + 1}${t}`, site: i, track: t, s: wrap(s - 60, length), block: 900 });
    }
  });

  return { length, n, step, x, z, th, curv, sites, crossovers, stations, signals, bounds: { x0, x1, z0, z1 } };
}

function evalSeg(g: Seg, x0: number, z0: number, th0: number, s: number) {
  if (g.kind === 'S') return { x: x0 + Math.cos(th0) * s, z: z0 + Math.sin(th0) * s, th: th0 };
  const k = Math.sign(g.deg); // +1 left
  const th = th0 - (k * s) / g.r;
  return {
    x: x0 - k * g.r * (Math.sin(th) - Math.sin(th0)),
    z: z0 + k * g.r * (Math.cos(th) - Math.cos(th0)),
    th,
  };
}

/** Pose of the centre-line at chainage s (wrapped, linearly interpolated). */
export function poseAt(r: Route, s: number, out: Pose = { x: 0, z: 0, tx: 1, tz: 0, rx: 0, rz: 1 }): Pose {
  const u = wrap(s, r.length) / r.step;
  const i = Math.floor(u) % r.n;
  const j = (i + 1) % r.n;
  const f = u - Math.floor(u);
  out.x = r.x[i] + (r.x[j] - r.x[i]) * f;
  out.z = r.z[i] + (r.z[j] - r.z[i]) * f;
  let a = r.th[i], b = r.th[j];
  if (b - a > Math.PI) b -= 2 * Math.PI;
  else if (a - b > Math.PI) b += 2 * Math.PI;
  const th = a + (b - a) * f;
  out.tx = Math.cos(th);
  out.tz = Math.sin(th);
  out.rx = -out.tz;
  out.rz = out.tx;
  return out;
}

/** World x/z of a point at chainage s, lateral offset off (along the right vector). */
export function pointAt(r: Route, s: number, off: number, p: Pose = poseAt(r, s)): { x: number; z: number } {
  return { x: p.x + p.rx * off, z: p.z + p.rz * off };
}
