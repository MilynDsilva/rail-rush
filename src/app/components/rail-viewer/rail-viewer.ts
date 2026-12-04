import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, effect, inject, input, output, signal, viewChild } from '@angular/core';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { Engine, Hud, Train, VEHICLE, VehicleKind } from '../../core/engine';
import { fbm, rng } from '../../core/noise';
import { OFFSET, PLATFORM_LEN, Pose, Route, TrackId, crossoverOffset, poseAt } from '../../core/route';

export type CamMode = 'chase' | 'cab' | 'drone' | 'orbit';

const GAUGE = 1.435;
const GROUND_Y = -0.8;
const SLEEPER_SPACING = 0.65;
const CHUNK = 150;
const CHUNK_VIS = 650;
const UP = new THREE.Vector3(0, 1, 0);
const GRASS_TILE = 4; // metres per repeat of the grass detail texture
const GRASS_CHUNK = 150;
const GRASS_VIS = 350;

interface KitPart {
  name: string;
  data: Record<string, unknown>;
  object: THREE.Object3D;
  prims: { geometry: THREE.BufferGeometry; material: THREE.Material }[];
}

interface CarView {
  /** train id; resolved against the engine every frame because a new game creates new Train objects */
  trainId: string;
  index: number;
  obj: THREE.Object3D;
}

interface Pick {
  title: string;
  rows: [string, string][];
  x: number;
  y: number;
}

/**
 * Rail Rush 3D view: instances the Blender kit (train_kit.glb) along the double-track loop and
 * steps the game engine inside its render loop (outside Angular's zone).
 */
@Component({
  selector: 'app-rail-viewer',
  templateUrl: './rail-viewer.html',
  styleUrl: './rail-viewer.scss',
})
export class RailViewer implements AfterViewInit, OnDestroy {
  readonly engine = input.required<Engine>();
  readonly cam = input<CamMode>('chase');
  readonly night = input(false);
  /** ~10 Hz HUD snapshot (emitted inside the Angular zone). */
  readonly tick = output<Hud>();

  readonly ready = signal(false);
  readonly loading = signal('Loading Blender train kit…');
  readonly error = signal<string | null>(null);
  readonly picked = signal<Pick | null>(null);

  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');
  private readonly zone = inject(NgZone);

  private renderer!: THREE.WebGLRenderer;
  private labels!: CSS2DRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(55, 1, 0.3, 9000);
  private controls!: OrbitControls;
  private sun!: THREE.DirectionalLight;
  private hemi!: THREE.HemisphereLight;
  private sky!: Sky;
  private headlight!: THREE.SpotLight;
  private resizeObs?: ResizeObserver;
  private frame = 0;
  private lastT = performance.now();
  private lastHud = 0;
  private disposed = false;
  /** Phones / tablets: lighter scene (no MSAA, lower pixel ratio, smaller shadows, fewer trees, coarser terrain). */
  private readonly low = window.matchMedia('(pointer: coarse)').matches || Math.min(window.innerWidth, window.innerHeight) < 520;
  private readonly sunDir = new THREE.Vector3(0.5, 0.7, 0.3).normalize();

  private kit = new Map<string, KitPart>();
  private cars: CarView[] = [];
  private chunks: { centre: THREE.Vector3; meshes: THREE.Object3D[] }[] = [];
  private grassChunks: { centre: THREE.Vector3; meshes: THREE.Object3D[] }[] = [];
  private signals: { id: string; red: THREE.MeshStandardMaterial; green: THREE.MeshStandardMaterial }[] = [];
  private stands = new Map<string, { mat: THREE.MeshStandardMaterial; obj: THREE.Object3D }>();
  private glowMats: THREE.MeshStandardMaterial[] = [];
  private windowMats = new Set<THREE.MeshStandardMaterial>();
  private switchTag!: CSS2DObject;
  private stopTag!: CSS2DObject;
  private dist!: (x: number, z: number) => number;
  private stationDist!: (x: number, z: number) => number;

  // camera state
  private camTarget = new THREE.Vector3();
  private chaseDist = 32;
  private follow = true;
  private lastLoco = new THREE.Vector3();
  private flight?: { fromP: THREE.Vector3; toP: THREE.Vector3; fromT: THREE.Vector3; toT: THREE.Vector3; t0: number; ms: number };
  private downAt = { x: 0, y: 0 };
  private readonly raycaster = new THREE.Raycaster();
  private readonly tmpPose: Pose = { x: 0, z: 0, tx: 1, tz: 0, rx: 0, rz: 1 };

  constructor() {
    effect(() => {
      const m = this.cam();
      if (!this.controls) return;
      this.controls.enabled = m === 'orbit';
      if (m === 'orbit') {
        this.follow = true;
        this.flight = undefined;
        const loco = this.cars[0]?.obj.position;
        if (loco) {
          this.controls.target.copy(loco);
          this.camera.position.copy(loco).add(new THREE.Vector3(-40, 30, 40));
        }
      }
    });
    effect(() => {
      const n = this.night();
      if (this.headlight) this.applyLighting(n);
    });
  }

  ngAfterViewInit(): void {
    this.zone.runOutsideAngular(() => this.init());
  }

  ngOnDestroy(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frame);
    this.resizeObs?.disconnect();
    this.controls?.dispose();
    this.scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) {
        m.geometry?.dispose();
        (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x?.dispose());
      }
    });
    this.renderer?.dispose();
    this.labels?.domElement.remove();
  }

  // ------------------------------------------------------------------ public API
  /** Fly the free camera to a chainage (minimap / scrubber). */
  flyToChainage(s: number): void {
    const r = this.engine().route;
    const p = poseAt(r, s);
    const target = new THREE.Vector3(p.x, 0, p.z);
    const pos = target.clone().add(new THREE.Vector3(-p.tx * 70 - p.rx * 60, 55, -p.tz * 70 - p.rz * 60));
    this.follow = false;
    this.flight = { fromP: this.camera.position.clone(), toP: pos, fromT: this.controls.target.clone(), toT: target, t0: performance.now(), ms: 1100 };
  }

  snapshot(): void {
    this.renderer.render(this.scene, this.camera);
    const a = document.createElement('a');
    a.download = `rail-rush-${Date.now()}.png`;
    a.href = this.renderer.domElement.toDataURL('image/png');
    a.click();
  }

  closePicked(): void {
    this.picked.set(null);
  }

  // ------------------------------------------------------------------ setup
  private async init(): Promise<void> {
    const el = this.host().nativeElement;
    this.renderer = new THREE.WebGLRenderer({ antialias: !this.low, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, this.low ? 1.5 : 2));
    this.renderer.domElement.style.touchAction = 'none';
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.9;
    el.appendChild(this.renderer.domElement);
    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    el.appendChild(this.labels.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.minDistance = 8;
    this.controls.maxDistance = 3000;
    this.controls.enabled = this.cam() === 'orbit';
    this.controls.addEventListener('start', () => {
      this.flight = undefined;
    });

    this.renderer.domElement.addEventListener('pointerdown', (e) => (this.downAt = { x: e.clientX, y: e.clientY }));
    this.renderer.domElement.addEventListener('pointerup', (e) => {
      if (Math.hypot(e.clientX - this.downAt.x, e.clientY - this.downAt.y) < 5) this.pick(e);
    });
    this.renderer.domElement.addEventListener(
      'wheel',
      (e) => {
        if (this.cam() === 'chase') this.chaseDist = THREE.MathUtils.clamp(this.chaseDist * (e.deltaY > 0 ? 1.1 : 0.9), 14, 140);
      },
      { passive: true },
    );

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(el);
    this.resize();

    try {
      await this.loadKit('models/train_kit.glb');
      if (this.disposed) return;
      this.setStatus('Laying track…');
      await nextFrame();
      this.buildWorld();
      this.applyLighting(this.night());
      this.zone.run(() => {
        this.loading.set('');
        this.ready.set(true);
      });
      this.lastT = performance.now();
      this.loop();
    } catch (err) {
      console.error(err);
      this.zone.run(() => this.error.set(String((err as Error)?.message ?? err)));
    }
  }

  private setStatus(s: string): void {
    this.zone.run(() => this.loading.set(s));
  }

  private async loadKit(url: string): Promise<void> {
    const gltf = await new GLTFLoader().loadAsync(url, (e) => {
      if (e.total) this.setStatus(`Loading Blender train kit… ${Math.round((e.loaded / e.total) * 100)}%`);
    });
    for (const obj of [...gltf.scene.children]) {
      const prims: KitPart['prims'] = [];
      obj.updateMatrixWorld(true);
      obj.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          m.castShadow = true;
          m.receiveShadow = true;
          prims.push({ geometry: m.geometry, material: m.material as THREE.Material });
        }
      });
      this.kit.set(obj.name, { name: obj.name, data: obj.userData ?? {}, object: obj, prims });
      // vehicle sizes from the kit extras
      const k = obj.name as VehicleKind;
      if (VEHICLE[k] && typeof obj.userData?.['length'] === 'number') {
        VEHICLE[k].length = obj.userData['length'] as number;
        VEHICLE[k].bogieX = obj.userData['bogie_x'] as number;
      }
    }
    for (const need of ['loco_passenger', 'coach', 'sleeper', 'station', 'signal']) {
      if (!this.kit.has(need)) throw new Error(`train_kit.glb is missing "${need}"`);
    }
  }

  private buildWorld(): void {
    const engine = this.engine();
    const r = engine.route;
    this.scene.fog = new THREE.Fog(0xcfe0ee, 900, 4200);

    // lights + sky
    this.hemi = new THREE.HemisphereLight(0xdfeeff, 0x4a5a32, 1.1);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff2dd, 2.6);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.setScalar(this.low ? 1024 : 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -140; sc.right = 140; sc.top = 140; sc.bottom = -140; sc.near = 10; sc.far = 900;
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.6;
    this.scene.add(this.sun, this.sun.target);
    this.sky = new Sky();
    this.sky.scale.setScalar(8000);
    this.scene.add(this.sky);

    this.buildDistanceField(r);
    this.buildTerrain(r);
    this.buildTrack(r);
    this.buildSleepers(r);
    this.buildStations(r);
    this.buildLineside(r);
    this.buildScenery(r);
    this.buildTrains(engine);
    this.buildTags();
    this.updateCars();
    const loco = this.cars[0].obj;
    this.lastLoco.copy(loco.position);
    this.camera.position.copy(loco.position).add(new THREE.Vector3(-60, 30, 50));
    this.camTarget.copy(loco.position);
  }

  /** Nearest distance to the route centre-line, via a coarse bucket grid. */
  private buildDistanceField(r: Route): void {
    const B = 60;
    const buckets = new Map<number, number[]>();
    const key = (i: number, j: number) => i * 100003 + j;
    const pts: number[] = [];
    for (let i = 0; i < r.n; i += 4) pts.push(r.x[i], r.z[i]);
    for (let k = 0; k < pts.length; k += 2) {
      const kk = key(Math.floor(pts[k] / B), Math.floor(pts[k + 1] / B));
      (buckets.get(kk) ?? buckets.set(kk, []).get(kk)!).push(pts[k], pts[k + 1]);
    }
    this.dist = (x, z) => {
      const bi = Math.floor(x / B), bj = Math.floor(z / B);
      let best = Infinity;
      for (let i = -2; i <= 2; i++)
        for (let j = -2; j <= 2; j++) {
          const b = buckets.get(key(bi + i, bj + j));
          if (!b) continue;
          for (let k = 0; k < b.length; k += 2) {
            const d = (b[k] - x) ** 2 + (b[k + 1] - z) ** 2;
            if (d < best) best = d;
          }
        }
      return Math.sqrt(best);
    };
    const st = r.stations.map((s) => {
      const p = poseAt(r, s.s);
      const side = s.track === 'A' ? -1 : 1;
      return { x: p.x + p.rx * side * 14, z: p.z + p.rz * side * 14, tx: p.tx, tz: p.tz };
    });
    // distance to the station "box" (platform + building), so the terrain stays flat there
    this.stationDist = (x, z) => {
      let best = Infinity;
      for (const s of st) {
        const dx = x - s.x, dz = z - s.z;
        const along = Math.abs(dx * s.tx + dz * s.tz) - 75;
        const across = Math.abs(-dx * s.tz + dz * s.tx) - 16;
        best = Math.min(best, Math.hypot(Math.max(0, along), Math.max(0, across)));
      }
      return best;
    };
  }

  private terrainY(x: number, z: number, d = this.dist(x, z)): number {
    const m = Math.min(smoothstep(12, 140, d), smoothstep(4, 90, this.stationDist(x, z)));
    const hills = fbm(x / 420, z / 420, 4) * 70 - 22 + fbm(x / 90 + 50, z / 90, 3) * 10;
    return GROUND_Y + Math.max(-2, hills) * m;
  }

  private buildTerrain(r: Route): void {
    const pad = 900;
    const { x0, x1, z0, z1 } = r.bounds;
    const w = x1 - x0 + pad * 2, h = z1 - z0 + pad * 2;
    const cell = this.low ? 16 : 10;
    const nx = Math.ceil(w / cell), nz = Math.ceil(h / cell);
    const geo = new THREE.PlaneGeometry(w, h, nx, nz);
    geo.rotateX(-Math.PI / 2);
    geo.translate((x0 + x1) / 2, 0, (z0 + z1) / 2);
    const pos = geo.attributes['position'] as THREE.BufferAttribute;
    const uv = geo.attributes['uv'] as THREE.BufferAttribute;
    const col = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    const lush = new THREE.Color('#48692d'), meadow = new THREE.Color('#62833a'), fresh = new THREE.Color('#7f9a48');
    const dry = new THREE.Color('#a49c63'), damp = new THREE.Color('#38552a'), dirt = new THREE.Color('#7d6a4c'), rock = new THREE.Color('#8a857a');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      const d = this.dist(x, z);
      const y = this.terrainY(x, z, d);
      pos.setY(i, y);
      uv.setXY(i, x / GRASS_TILE, z / GRASS_TILE);
      // large meadows, medium patches, small mottling
      const big = fbm(x / 380 + 11, z / 380 - 4, 3);
      const mid = fbm(x / 70, z / 70, 3);
      const small = fbm(x / 14 + 3, z / 14, 2);
      c.copy(lush).lerp(meadow, smoothstep(0.3, 0.6, big)).lerp(fresh, smoothstep(0.55, 0.8, mid) * 0.7);
      c.lerp(dry, smoothstep(0.55, 0.8, fbm(x / 160 - 7, z / 160 + 2, 3)) * 0.8);
      if (y < GROUND_Y + 1.5 && d > 30) c.lerp(damp, (1 - smoothstep(GROUND_Y - 2, GROUND_Y + 1.5, y)) * 0.6);
      c.multiplyScalar(0.8 + small * 0.4);
      // worn shoulder next to the ballast, rocky hill tops
      if (d < 10) c.lerp(dirt, (1 - smoothstep(5.2, 10, d)) * (0.75 + small * 0.25));
      if (y > 22) c.lerp(rock, smoothstep(22, 42, y) * 0.65 * (0.6 + small * 0.6));
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.computeVertexNormals();
    const tex = grassTexture();
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: tex, roughness: 0.97 });
    // sample the detail map at two scales so the tiling never shows
    mat.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace(
        '#include <map_fragment>',
        `vec3 g1 = texture2D(map, vMapUv).rgb;
         vec3 g2 = texture2D(map, vMapUv * 0.173 + vec2(0.31, 0.77)).rgb;
         vec3 g3 = texture2D(map, vMapUv * 0.031 + vec2(0.57, 0.13)).rgb;
         diffuseColor.rgb *= g1 * (0.55 + 0.9 * g2) * (0.7 + 0.6 * g3);`,
      );
    };
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    this.buildGrass(r);
  }

  /** A light sprinkle of wildflower clusters near the line (3 instanced draws per chunk, drawn near the camera only). */
  private buildGrass(r: Route): void {
    const rand = rng(77);
    const flower = new THREE.IcosahedronGeometry(0.1, 0);
    flower.translate(0, 0.32, 0);
    const flowerMat = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    const flowerCols = ['#ffffff', '#ffd84a', '#c88bff', '#ff8fa6'].map((h) => new THREE.Color(h));
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), pos = new THREE.Vector3();
    const p: Pose = { ...this.tmpPose };
    const L = r.length;
    for (let c0 = 0; c0 < L; c0 += GRASS_CHUNK) {
      const len = Math.min(GRASS_CHUNK, L - c0);
      const mats: THREE.Matrix4[] = [], cols: THREE.Color[] = [];
      for (let k = 0; k < 4; k++) {
        // one cluster: a single colour, 15–40 heads within a few metres
        poseAt(r, c0 + rand() * len, p);
        const lat = (rand() < 0.5 ? -1 : 1) * (8 + rand() * 50);
        const cx = p.x + p.rx * lat, cz = p.z + p.rz * lat;
        if (this.dist(cx, cz) < 7 || this.stationDist(cx, cz) < 3) continue;
        const colr = flowerCols[Math.floor(rand() * flowerCols.length)];
        const n = 15 + Math.floor(rand() * 25);
        for (let i = 0; i < n; i++) {
          const a = rand() * Math.PI * 2, rr = Math.sqrt(rand()) * (2 + rand() * 3);
          const x = cx + Math.cos(a) * rr, z = cz + Math.sin(a) * rr;
          const sz = 0.7 + rand() * 0.6;
          q.setFromAxisAngle(UP, rand() * 6.28);
          pos.set(x, this.terrainY(x, z) - 0.05, z);
          mats.push(m.compose(pos, q, sc.set(sz, sz, sz)).clone());
          cols.push(colr);
        }
      }
      if (!mats.length) continue;
      const im = new THREE.InstancedMesh(flower, flowerMat, mats.length);
      mats.forEach((mm, i) => {
        im.setMatrixAt(i, mm);
        im.setColorAt(i, cols[i]);
      });
      im.computeBoundingSphere();
      this.scene.add(im);
      const pc = poseAt(r, c0 + len / 2);
      this.grassChunks.push({ centre: new THREE.Vector3(pc.x, 0, pc.z), meshes: [im] });
    }
  }

  /** Sweep a 2D (lateral, height) profile along the route at a variable lateral offset. */
  private sweep(r: Route, s0: number, len: number, step: number, off: (s: number) => number, prof: [number, number][], closed: boolean, uvScale = 0): THREE.BufferGeometry {
    const n = Math.max(2, Math.ceil(len / step) + 1);
    const m = prof.length;
    const pos = new Float32Array(n * m * 3);
    const uv = new Float32Array(n * m * 2);
    const p: Pose = { ...this.tmpPose };
    for (let i = 0; i < n; i++) {
      const s = s0 + (i / (n - 1)) * len;
      poseAt(r, s, p);
      const o = off(s);
      for (let k = 0; k < m; k++) {
        const [lat, y] = prof[k];
        const j = (i * m + k) * 3;
        pos[j] = p.x + p.rx * (o + lat);
        pos[j + 1] = y;
        pos[j + 2] = p.z + p.rz * (o + lat);
        uv[(i * m + k) * 2] = uvScale ? (s - s0) * uvScale : i / (n - 1);
        uv[(i * m + k) * 2 + 1] = uvScale ? (lat + 5) * uvScale : k / (m - 1);
      }
    }
    const idx: number[] = [];
    const segs = closed ? m : m - 1;
    for (let i = 0; i < n - 1; i++)
      for (let k = 0; k < segs; k++) {
        const a = i * m + k, b = i * m + ((k + 1) % m), c = (i + 1) * m + k, d = (i + 1) * m + ((k + 1) % m);
        idx.push(a, c, b, b, c, d);
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }

  private buildTrack(r: Route): void {
    const L = r.length;
    // combined ballast bed under both tracks
    const ballastTex = gravelTexture();
    ballastTex.wrapS = ballastTex.wrapT = THREE.RepeatWrapping;
    const ballast = new THREE.Mesh(
      this.sweep(r, 0, L, 2, () => 0, [[-5.0, GROUND_Y - 0.2], [-3.9, -0.37], [3.9, -0.37], [5.0, GROUND_Y - 0.2]], false, 0.25),
      new THREE.MeshStandardMaterial({ map: ballastTex, color: 0xb0a898, roughness: 1 }),
    );
    ballast.receiveShadow = true;
    this.scene.add(ballast);

    const railMat = new THREE.MeshStandardMaterial({ color: 0x9aa1a8, metalness: 0.85, roughness: 0.32 });
    const webMat = new THREE.MeshStandardMaterial({ color: 0x4a3b30, metalness: 0.4, roughness: 0.8 });
    const head: [number, number][] = [[-0.036, -0.05], [0.036, -0.05], [0.036, 0], [-0.036, 0]];
    const web: [number, number][] = [[-0.075, -0.17], [0.075, -0.17], [0.012, -0.05], [-0.012, -0.05]];
    const addRail = (s0: number, len: number, step: number, off: (s: number) => number) => {
      for (const side of [-1, 1]) {
        const o = (s: number) => off(s) + (side * GAUGE) / 2;
        const a = new THREE.Mesh(this.sweep(r, s0, len, step, o, head, true), railMat);
        const b = new THREE.Mesh(this.sweep(r, s0, len, step, o, web, true), webMat);
        a.receiveShadow = b.receiveShadow = true;
        a.castShadow = true;
        this.scene.add(a, b);
      }
    };
    for (const t of ['A', 'B'] as TrackId[]) addRail(0, L, 2, () => OFFSET[t]);
    for (const c of r.crossovers) {
      addRail(c.s0 - 2, c.len + 4, 1, (s) => crossoverOffset(c, s, L));
      // short sleepers (timbers) under the crossover, between the two tracks
      const kitSleeper = this.kit.get('sleeper')!;
      const n = Math.floor(c.len / SLEEPER_SPACING);
      const m = new THREE.Matrix4();
      const p: Pose = { ...this.tmpPose };
      for (const prim of kitSleeper.prims) {
        const im = new THREE.InstancedMesh(prim.geometry, prim.material, n);
        for (let i = 0; i < n; i++) {
          const s = c.s0 + 6 + (i / n) * (c.len - 12);
          poseAt(r, s, p);
          const o = crossoverOffset(c, s, L);
          m.makeBasis(new THREE.Vector3(p.tx, 0, p.tz), UP, new THREE.Vector3(p.rx, 0, p.rz));
          m.setPosition(p.x + p.rx * o, -0.002, p.z + p.rz * o);
          im.setMatrixAt(i, m);
        }
        im.receiveShadow = true;
        im.computeBoundingSphere();
        this.scene.add(im);
      }
    }
  }

  private buildSleepers(r: Route): void {
    const L = r.length;
    const kitSleeper = this.kit.get('sleeper')!;
    const m = new THREE.Matrix4();
    const p: Pose = { ...this.tmpPose };
    const t = new THREE.Vector3(), rv = new THREE.Vector3();
    for (const tr of ['A', 'B'] as TrackId[]) {
      for (let c0 = 0; c0 < L; c0 += CHUNK) {
        const len = Math.min(CHUNK, L - c0);
        const n = Math.floor(len / SLEEPER_SPACING);
        const meshes: THREE.Object3D[] = [];
        for (const prim of kitSleeper.prims) {
          const im = new THREE.InstancedMesh(prim.geometry, prim.material, n);
          for (let i = 0; i < n; i++) {
            poseAt(r, c0 + i * SLEEPER_SPACING, p);
            t.set(p.tx, 0, p.tz);
            rv.set(p.rx, 0, p.rz);
            m.makeBasis(t, UP, rv);
            m.setPosition(p.x + p.rx * OFFSET[tr], 0, p.z + p.rz * OFFSET[tr]);
            im.setMatrixAt(i, m);
          }
          im.receiveShadow = true;
          im.computeBoundingSphere();
          meshes.push(im);
          this.scene.add(im);
        }
        const pc = poseAt(r, c0 + len / 2);
        this.chunks.push({ centre: new THREE.Vector3(pc.x, 0, pc.z), meshes });
      }
    }
  }

  private place(obj: THREE.Object3D, r: Route, s: number, off: number, y: number, flip = false): THREE.Object3D {
    const p = poseAt(r, s);
    const t = new THREE.Vector3(p.tx, 0, p.tz);
    const rv = new THREE.Vector3(p.rx, 0, p.rz);
    if (flip) {
      t.negate();
      rv.negate();
    }
    const m = new THREE.Matrix4().makeBasis(t, UP, rv);
    obj.quaternion.setFromRotationMatrix(m);
    obj.position.set(p.x + p.rx * off, y, p.z + p.rz * off);
    return obj;
  }

  private buildStations(r: Route): void {
    const kit = this.kit.get('station')!;
    const signY = (kit.data['sign_z'] as number) ?? 3.6;
    const signD = (kit.data['sign_y'] as number) ?? 4.8;
    const signX = (kit.data['sign_x'] as number) ?? 30;
    for (const st of r.stations) {
      const obj = kit.object.clone();
      this.place(obj, r, st.s, OFFSET[st.track], 0, st.track === 'B');
      this.scene.add(obj);
      this.collectGlow(obj);
      const tex = nameTexture(st.name);
      const mat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false });
      for (const sx of [-signX, signX]) {
        for (const face of [1, -1]) {
          const plane = new THREE.Mesh(new THREE.PlaneGeometry(3.1, 0.62), mat);
          plane.position.set(sx, signY, -signD + (face > 0 ? 0.11 : -0.11));
          if (face < 0) plane.rotation.y = Math.PI;
          obj.add(plane);
        }
      }
    }
  }

  private buildLineside(r: Route): void {
    const L = r.length;
    const sig = this.kit.get('signal')!;
    for (const s of r.signals) {
      const obj = sig.object.clone();
      const out = s.track === 'A' ? OFFSET.A - 2.7 : OFFSET.B + 2.7;
      this.place(obj, r, s.s, out, GROUND_Y + 0.3);
      let red!: THREE.MeshStandardMaterial, green!: THREE.MeshStandardMaterial;
      obj.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        const mat = m.material as THREE.MeshStandardMaterial;
        if (mat.name === 'lamp_red') m.material = red = mat.clone();
        if (mat.name === 'lamp_green') m.material = green = mat.clone();
      });
      this.signals.push({ id: s.id, red, green });
      this.scene.add(obj);
    }
    const stand = this.kit.get('switch_stand');
    if (stand) {
      for (const c of r.crossovers) {
        const obj = stand.object.clone();
        const out = c.from === 'A' ? OFFSET.A - 2.9 : OFFSET.B + 2.9;
        this.place(obj, r, (c.s0 - 8 + L) % L, out, GROUND_Y + 0.3);
        let mat!: THREE.MeshStandardMaterial;
        obj.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh && (m.material as THREE.Material).name === 'switch_target') m.material = mat = (m.material as THREE.MeshStandardMaterial).clone();
        });
        this.collectGlow(obj);
        this.stands.set(c.id, { mat, obj });
        this.scene.add(obj);
      }
    }
  }

  private collectGlow(obj: THREE.Object3D): void {
    obj.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && (m.material as THREE.Material).name === 'lamp_glow') this.glowMats.push(m.material as THREE.MeshStandardMaterial);
    });
  }

  private buildScenery(r: Route): void {
    const rand = rng(42);
    const { x0, x1, z0, z1 } = r.bounds;
    const pad = 700;
    const want: Record<string, THREE.Matrix4[]> = { tree_pine: [], tree_oak: [], bush: [], rock: [], house: [] };
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), pos = new THREE.Vector3();
    let tries = 0;
    while (want['tree_pine'].length + want['tree_oak'].length < (this.low ? 2200 : 5200) && tries++ < 60000) {
      const x = x0 - pad + rand() * (x1 - x0 + 2 * pad);
      const z = z0 - pad + rand() * (z1 - z0 + 2 * pad);
      const d = this.dist(x, z);
      if (d < 18 || this.stationDist(x, z) < 12) continue;
      const forest = fbm(x / 260 + 9, z / 260, 3);
      if (rand() > forest * 1.6 - 0.25) continue;
      const kind = fbm(x / 500, z / 500 + 3, 2) > 0.5 ? 'tree_pine' : 'tree_oak';
      const s = 0.75 + rand() * 0.7;
      q.setFromAxisAngle(UP, rand() * Math.PI * 2);
      pos.set(x, this.terrainY(x, z, d) - 0.2, z);
      want[kind].push(m.compose(pos, q, sc.set(s, s * (0.85 + rand() * 0.35), s)).clone());
    }
    for (let i = 0; i < (this.low ? 500 : 1400); i++) {
      const x = x0 - pad + rand() * (x1 - x0 + 2 * pad);
      const z = z0 - pad + rand() * (z1 - z0 + 2 * pad);
      const d = this.dist(x, z);
      if (d < 9 || this.stationDist(x, z) < 6) continue;
      const kind = rand() < 0.7 ? 'bush' : 'rock';
      const s = 0.6 + rand() * 1.4;
      q.setFromAxisAngle(UP, rand() * Math.PI * 2);
      pos.set(x, this.terrainY(x, z, d) - 0.1, z);
      want[kind].push(m.compose(pos, q, sc.set(s, s, s)).clone());
    }
    // small villages near each station
    for (const st of r.stations) {
      const p = poseAt(r, st.s);
      const side = st.track === 'A' ? -1 : 1;
      for (let i = 0; i < 9; i++) {
        const along = -110 + rand() * 220, across = side * (40 + rand() * 70);
        const x = p.x + p.tx * along + p.rx * across, z = p.z + p.tz * along + p.rz * across;
        if (this.dist(x, z) < 30) continue;
        q.setFromAxisAngle(UP, -Math.atan2(p.tz, p.tx) + (rand() < 0.5 ? 0 : Math.PI / 2));
        pos.set(x, this.terrainY(x, z) - 0.1, z);
        want['house'].push(m.compose(pos, q, sc.set(1, 1, 1)).clone());
      }
    }
    for (const [name, mats] of Object.entries(want)) {
      const part = this.kit.get(name);
      if (!part || !mats.length) continue;
      for (const prim of part.prims) {
        const im = new THREE.InstancedMesh(prim.geometry, prim.material, mats.length);
        mats.forEach((mm, i) => im.setMatrixAt(i, mm));
        im.castShadow = name !== 'rock' && name !== 'bush';
        im.receiveShadow = true;
        im.computeBoundingSphere();
        this.scene.add(im);
      }
    }
  }

  private buildTrains(engine: Engine): void {
    for (const t of [engine.player, ...engine.ai]) {
      t.cars.forEach((c, i) => {
        const part = this.kit.get(c.kind) ?? this.kit.get(t === engine.player ? 'coach' : 'wagon_hopper')!;
        const obj = part.object.clone();
        obj.userData = { ...obj.userData, train: t.id, car: i };
        this.scene.add(obj);
        this.cars.push({ trainId: t.id, index: i, obj });
        obj.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh && (m.material as THREE.Material).name === 'window_glass') this.windowMats.add(m.material as THREE.MeshStandardMaterial);
        });
      });
    }
    // headlight on the player's locomotive
    const loco = this.cars[0].obj;
    this.headlight = new THREE.SpotLight(0xfff1cc, 0, 420, Math.PI / 9, 0.45, 1.2);
    this.headlight.position.set(10.2, 2.3, 0);
    this.headlight.target.position.set(60, -1, 0);
    loco.add(this.headlight, this.headlight.target);
  }

  private buildTags(): void {
    const el = document.createElement('div');
    el.className = 'tag tag--switch';
    this.switchTag = new CSS2DObject(el);
    this.switchTag.visible = false;
    this.scene.add(this.switchTag);
    const el2 = document.createElement('div');
    el2.className = 'tag tag--stop';
    this.stopTag = new CSS2DObject(el2);
    this.stopTag.visible = false;
    this.scene.add(this.stopTag);
  }

  private applyLighting(night: boolean): void {
    const u = this.sky.material.uniforms;
    const sunDir = new THREE.Vector3().setFromSphericalCoords(1, THREE.MathUtils.degToRad(night ? 96 : 52), THREE.MathUtils.degToRad(210));
    u['turbidity'].value = night ? 0.6 : 6;
    u['rayleigh'].value = night ? 0.15 : 1.4;
    u['mieCoefficient'].value = 0.004;
    u['mieDirectionalG'].value = 0.8;
    u['sunPosition'].value.copy(sunDir);
    this.sky.visible = !night;
    this.scene.background = night ? new THREE.Color(0x070b16) : null;
    (this.scene.fog as THREE.Fog).color.set(night ? 0x0a0f1c : 0xcfe0ee);
    this.sun.color.set(night ? 0x8fa6d8 : 0xfff2dd);
    this.sun.intensity = night ? 0.25 : 2.6;
    this.hemi.intensity = night ? 0.18 : 1.1;
    this.renderer.toneMappingExposure = night ? 1.15 : 0.9;
    this.headlight.intensity = night ? 2200 : 120;
    this.glowMats.forEach((m) => (m.emissiveIntensity = night ? 4 : 0.6));
    this.windowMats.forEach((m) => {
      m.emissive.set(0xffd58a);
      m.emissiveIntensity = night ? 0.9 : 0;
    });
    this.sunDir.copy(sunDir);
  }

  // ------------------------------------------------------------------ frame loop
  private loop = (): void => {
    this.frame = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastT) / 1000);
    this.lastT = now;
    const engine = this.engine();
    engine.step(dt);
    this.headlight.visible = engine.headlights;
    this.updateCars();
    this.updateLineside(engine);
    this.updateCamera(dt);
    this.updateChunks();
    this.updateSun();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
    if (now - this.lastHud > 100) {
      this.lastHud = now;
      const h = engine.hud();
      this.zone.run(() => this.tick.emit(h));
    }
  };

  private updateCars(): void {
    const engine = this.engine();
    const r = engine.route;
    const pf = { ...this.tmpPose }, pr = { ...this.tmpPose };
    const f = new THREE.Vector3(), rt = new THREE.Vector3(), m = new THREE.Matrix4();
    const byId = new Map<string, Train>([engine.player, ...engine.ai].map((t) => [t.id, t]));
    for (const cv of this.cars) {
      const t = byId.get(cv.trainId);
      if (!t || !t.cars[cv.index]) continue;
      const c = t.cars[cv.index];
      const dc = t.d + c.rel;
      const da = dc + c.bogieX, db = dc - c.bogieX;
      poseAt(r, t.sAt(da, r.length), pf);
      poseAt(r, t.sAt(db, r.length), pr);
      const oa = t.offsetAt(da), ob = t.offsetAt(db);
      const ax = pf.x + pf.rx * oa, az = pf.z + pf.rz * oa;
      const bx = pr.x + pr.rx * ob, bz = pr.z + pr.rz * ob;
      f.set(ax - bx, 0, az - bz).normalize();
      rt.set(-f.z, 0, f.x);
      m.makeBasis(f, UP, rt);
      cv.obj.quaternion.setFromRotationMatrix(m);
      cv.obj.position.set((ax + bx) / 2, 0, (az + bz) / 2);
      // wreck pose: derailed cars slew off the rails and tilt; a collision jack-knifes the front
      const w = engine.over;
      if (w && t === engine.player) {
        const k = w.kind === 'derail' ? 1 : 0.45;
        const fade = Math.max(0, 1 - cv.index * (w.kind === 'derail' ? 0.22 : 0.4));
        const sgn = cv.index % 2 ? -1 : 1;
        cv.obj.rotateY(sgn * 0.24 * k * fade);
        cv.obj.rotateX(-0.3 * k * fade);
        cv.obj.position.addScaledVector(rt, 1.6 * k * fade * sgn);
        cv.obj.position.y += 0.35 * k * fade;
      }
    }
    const shake = engine.shake;
    if (shake > 0) this.camera.position.add(new THREE.Vector3((Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake, (Math.random() - 0.5) * shake));
  }

  private updateLineside(engine: Engine): void {
    const night = this.night();
    for (const s of this.signals) {
      const red = engine.aspects.get(s.id) === 'red';
      s.red.emissiveIntensity = red ? (night ? 8 : 5) : 0;
      s.green.emissiveIntensity = red ? 0 : night ? 8 : 5;
    }
    for (const [id, st] of this.stands) {
      const div = engine.switches.get(id);
      st.mat.color.set(div ? 0xf5a400 : 0x2f8f46);
      st.mat.emissive.set(div ? 0xf5a400 : 0x2f8f46);
      st.mat.emissiveIntensity = night ? 1.2 : 0.25;
    }
    // next switch + stop tags
    const r = engine.route;
    const nx = engine.nextCrossover(1400);
    if (nx) {
      const stand = this.stands.get(nx.c.id)!;
      const div = engine.switches.get(nx.c.id);
      this.switchTag.visible = true;
      this.switchTag.position.copy(stand.obj.position).setY(stand.obj.position.y + 3.4);
      const el = this.switchTag.element;
      const html = `<kbd>J</kbd> ${div ? `↗ To Track ${nx.c.to}` : '↑ Straight'} <small>${nx.dist.toFixed(0)} m</small>`;
      if (el.innerHTML !== html) el.innerHTML = html;
      el.classList.toggle('on', !!div);
    } else this.switchTag.visible = false;
    const p = engine.player;
    const s = p.sAt(p.d, r.length);
    let next: { st: (typeof r.stations)[number]; dist: number } | null = null;
    for (const st of r.stations) {
      const dd = (st.s - s + r.length) % r.length;
      if (!next || dd < next.dist) next = { st, dist: dd };
    }
    if (next && next.dist < 1600 && next.dist > -PLATFORM_LEN) {
      const stopS = next.st.s + p.length / 2 - p.cars[0].length / 2;
      const pose = poseAt(r, stopS, this.tmpPose);
      const o = OFFSET[next.st.track];
      this.stopTag.visible = true;
      this.stopTag.position.set(pose.x + pose.rx * o, 6.2, pose.z + pose.rz * o);
      const html = `■ STOP · ${next.st.name} <small>Track ${next.st.track}</small>`;
      if (this.stopTag.element.innerHTML !== html) this.stopTag.element.innerHTML = html;
    } else this.stopTag.visible = false;
  }

  private updateCamera(dt: number): void {
    const mode = this.cam();
    const loco = this.cars[0].obj;
    const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(loco.quaternion);
    const right = new THREE.Vector3(0, 0, 1).applyQuaternion(loco.quaternion);
    const k = 1 - Math.exp(-dt * 5);
    if (mode === 'orbit') {
      if (this.flight) {
        const f = this.flight;
        const u = Math.min(1, (performance.now() - f.t0) / f.ms);
        const e = u < 0.5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
        this.camera.position.lerpVectors(f.fromP, f.toP, e);
        this.controls.target.lerpVectors(f.fromT, f.toT, e);
        if (u >= 1) this.flight = undefined;
      } else if (this.follow) {
        const delta = loco.position.clone().sub(this.lastLoco);
        this.camera.position.add(delta);
        this.controls.target.add(delta);
      }
      this.controls.update();
    } else {
      let pos: THREE.Vector3, look: THREE.Vector3;
      if (mode === 'cab') {
        pos = loco.localToWorld(new THREE.Vector3((this.engine().player.cars[0].length - 0.96) / 2 + 0.6, 3.2, 0));
        const e = this.engine();
        const p = e.player;
        const sAhead = p.sAt(p.frontD() + 90, e.route.length);
        const pa = poseAt(e.route, sAhead, this.tmpPose);
        const oa = p.offsetAt(p.frontD() + 90);
        look = new THREE.Vector3(pa.x + pa.rx * oa, 1.2, pa.z + pa.rz * oa);
        this.camera.position.copy(pos);
        this.camTarget.lerp(look, 1 - Math.exp(-dt * 8));
      } else if (mode === 'drone') {
        const mid = this.cars[Math.min(2, this.engine().player.cars.length - 1)].obj.position;
        pos = mid.clone().addScaledVector(right, -70).addScaledVector(fwd, -25).add(new THREE.Vector3(0, 48, 0));
        look = mid.clone();
        this.camera.position.lerp(pos, k * 0.6);
        this.camTarget.lerp(look, k);
      } else {
        const d = this.chaseDist;
        pos = loco.position.clone().addScaledVector(fwd, -d).add(new THREE.Vector3(0, 4 + d * 0.28, 0));
        look = loco.position.clone().addScaledVector(fwd, 18).add(new THREE.Vector3(0, 2.5, 0));
        this.camera.position.lerp(pos, k);
        this.camTarget.lerp(look, k * 1.4);
      }
      const minY = this.terrainY(this.camera.position.x, this.camera.position.z) + 1.5;
      if (this.camera.position.y < minY) this.camera.position.y = minY;
      this.camera.lookAt(this.camTarget);
      this.controls.target.copy(this.camTarget);
    }
    this.lastLoco.copy(loco.position);
    const fov = (mode === 'cab' ? 62 : 55) * (this.camera.aspect < 1 ? 1.3 : 1); // wider view on portrait phones
    if (this.camera.fov !== fov) {
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
    }
  }

  private updateChunks(): void {
    const c = this.camera.position;
    const far = (this.cam() === 'orbit' ? CHUNK_VIS * 1.6 : CHUNK_VIS) * (this.low ? 0.7 : 1);
    for (const ch of this.chunks) {
      const vis = Math.hypot(ch.centre.x - c.x, ch.centre.z - c.z) < far;
      for (const m of ch.meshes) m.visible = vis;
    }
    for (const ch of this.grassChunks) {
      const vis = Math.hypot(ch.centre.x - c.x, ch.centre.z - c.z) < GRASS_VIS;
      for (const m of ch.meshes) m.visible = vis;
    }
  }

  private updateSun(): void {
    const loco = this.cars[0].obj.position;
    const dir = this.sunDir;
    this.sun.target.position.copy(loco);
    this.sun.position.copy(loco).addScaledVector(dir, 400);
  }

  private resize(): void {
    const el = this.host().nativeElement;
    const w = el.clientWidth || 1, h = el.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.labels?.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private pick(e: PointerEvent): void {
    const b = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.cars.map((c) => c.obj), true);
    if (!hits.length) {
      this.zone.run(() => this.picked.set(null));
      return;
    }
    let o: THREE.Object3D | null = hits[0].object;
    while (o && o.userData['train'] === undefined) o = o.parent;
    if (!o) return;
    const engine = this.engine();
    const t = [engine.player, ...engine.ai].find((x) => x.id === o!.userData['train'])!;
    const car = t.cars[o.userData['car'] as number];
    const L = engine.route.length;
    const s = t.sAt(t.d + car.rel, L);
    const pick: Pick = {
      title: t.name,
      rows: [
        ['Vehicle', `${VEHICLE[car.kind].label} (${(o.userData['car'] as number) + 1}/${t.cars.length})`],
        ['Speed', `${(t.v * 3.6).toFixed(0)} km/h`],
        ['Track', t.track],
        ['Chainage', `${s.toFixed(0)} m`],
        ['Length', `${car.length.toFixed(1)} m · train ${t.length.toFixed(0)} m`],
      ],
      x: Math.min(e.clientX - b.left + 14, b.width - 260),
      y: Math.min(e.clientY - b.top + 14, b.height - 180),
    };
    this.zone.run(() => this.picked.set(pick));
  }
}

function smoothstep(a: number, b: number, x: number): number {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
}

function nextFrame(): Promise<void> {
  return new Promise((res) => requestAnimationFrame(() => res()));
}

/** Light, slightly green grass detail (multiplied with the terrain's vertex colours). */
function grassTexture(): THREE.CanvasTexture {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d')!;
  g.fillStyle = 'rgb(196,206,176)';
  g.fillRect(0, 0, S, S);
  const rand = rng(11);
  // soft blotches
  for (let i = 0; i < 40; i++) {
    const v = 170 + rand() * 60;
    g.fillStyle = `rgba(${v - 10},${v},${v - 40},0.35)`;
    g.beginPath();
    g.arc(rand() * S, rand() * S, 6 + rand() * 22, 0, Math.PI * 2);
    g.fill();
  }
  // grass blades (drawn wrapped so the tile is seamless)
  g.lineCap = 'round';
  for (let i = 0; i < 3200; i++) {
    const x = rand() * S, y = rand() * S;
    const len = 3 + rand() * 7, a = -Math.PI / 2 + (rand() - 0.5) * 1.1;
    const v = rand();
    g.strokeStyle = v < 0.5 ? `rgba(${120 + v * 80},${150 + v * 70},${90 + v * 40},0.8)` : `rgba(${215 + v * 30},${228 + v * 20},${185 + v * 30},0.75)`;
    g.lineWidth = 0.8 + rand() * 1.2;
    for (const ox of [0, -S, S])
      for (const oy of [0, -S, S]) {
        if ((ox && Math.abs(x + ox - S / 2) > S / 2 + 16) || (oy && Math.abs(y + oy - S / 2) > S / 2 + 16)) continue;
        g.beginPath();
        g.moveTo(x + ox, y + oy);
        g.lineTo(x + ox + Math.cos(a) * len, y + oy + Math.sin(a) * len);
        g.stroke();
      }
  }
  // a few soil specks
  for (let i = 0; i < 160; i++) {
    g.fillStyle = `rgba(110,92,64,${0.25 + rand() * 0.3})`;
    g.fillRect(rand() * S, rand() * S, 1 + rand() * 2, 1 + rand() * 2);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function gravelTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  g.fillStyle = '#8c857a';
  g.fillRect(0, 0, 256, 256);
  const rand = rng(5);
  for (let i = 0; i < 2600; i++) {
    const v = 90 + Math.floor(rand() * 110);
    g.fillStyle = `rgb(${v},${v - 6},${v - 14})`;
    g.beginPath();
    g.arc(rand() * 256, rand() * 256, 1 + rand() * 3, 0, Math.PI * 2);
    g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

function nameTexture(name: string): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 102;
  const g = c.getContext('2d')!;
  g.fillStyle = '#1d3557';
  g.fillRect(0, 0, 512, 102);
  g.strokeStyle = '#ffffff';
  g.lineWidth = 5;
  g.strokeRect(8, 8, 496, 86);
  g.fillStyle = '#ffffff';
  g.font = '700 46px "Nunito Sans", system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(name, 256, 54);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
