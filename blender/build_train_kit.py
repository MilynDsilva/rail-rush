"""Rail Rush train kit generator (Blender Python API / bpy).

Builds a low-poly, instancing-friendly kit for the Rail Rush game and exports ONE glTF binary:
  <out>/train_kit.glb              kit objects only (custom props -> glTF extras -> three.js userData)
  <out>/train_kit_preview.png      3/4 view: passenger train at the station, freight train on track 2
  <out>/train_kit_preview_nose.png close-up of the locomotive nose
  <out>/train_kit.blend            (optional, --save-blend)

Usage:
  /Applications/Blender.app/Contents/MacOS/Blender -b --python blender/build_train_kit.py -- \
      [--out public/models] [--no-render] [--save-blend] [--samples 48]

Coordinate contract (Blender, Z-up, metres):
  every vehicle runs +X (front of a locomotive at +X), lateral Y (+Y = LEFT), Z up.
  Rail top is z = 0, track centre is y = 0 (standard gauge 1.435 m).
  glTF export is Y-up: three.js x = Blender x, y = Blender z, z = -Blender y, so in the viewer
  the local basis is (forward, up, right).
  Every kit part is a top-level object with identity transform; origin is its anchor point.
  Custom props: kit_role, part, label (+ length / bogie_x for vehicles).
    vehicle   loco_passenger, loco_freight, coach, wagon_hopper, wagon_container
              origin = car centre at rail top; props length (buffer to buffer), bogie_x (+-)
    track     sleeper (centred on the track, top at rail foot z = -RAIL_H)
    lineside  signal (origin at ground beside the track, lamps face -X = towards the train,
              materials lamp_red / lamp_green are tinted by the viewer),
              switch_stand (material switch_target tinted by the viewer)
    station   station (platform on +Y side, platform edge at y = PLATFORM_EDGE; origin on the
              adjacent track centre at rail top; length 120 m centred on x = 0)
    scenery   tree_pine, tree_oak, bush, rock, house (origin at ground)
"""
import bpy, bmesh, math, os, sys, time, random
from mathutils import Vector, Matrix

ARGV = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []


def arg(name, default=None):
    return ARGV[ARGV.index(name) + 1] if name in ARGV else default


HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.abspath(arg("--out", os.path.join(HERE, "..", "public", "models")))
os.makedirs(OUT, exist_ok=True)

GAUGE = 1.435
RAIL_H = 0.17
WHEEL_R = 0.46
BODY_W = 3.0
FLOOR_Z = 1.15
PLATFORM_EDGE = 1.75
PLATFORM_Z = 0.95

MAT = {}
COLLS = {}
KIT = []


def srgb(hexstr):
    h = hexstr.lstrip("#")
    c = [int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
    return tuple(v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in c)


# ============================================================ mesh toolkit
class Acc:
    """Accumulates primitives into one mesh; per-face material is a MAT key."""

    def __init__(self):
        self.v, self.f, self.m = [], [], []

    def add(self, verts, faces, mat, mtx=None):
        o = len(self.v)
        if mtx is not None:
            self.v.extend((mtx @ Vector(p))[:] for p in verts)
        else:
            self.v.extend(tuple(p) for p in verts)
        self.f.extend([i + o for i in f] for f in faces)
        self.m.extend([mat] * len(faces) if isinstance(mat, str) else mat)

    def merge(self, other, mtx=None):
        self.add(other.v, other.f, other.m, mtx)


BOX_F = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7)]


def bx(acc, x0, x1, y0, y1, z0, z1, mat, mtx=None):
    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    z0, z1 = sorted((z0, z1))
    acc.add([(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
             (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)], BOX_F, mat, mtx)


def basis(d):
    d = Vector(d).normalized()
    h = Vector((0, 0, 1)) if abs(d.z) < 0.9 else Vector((1, 0, 0))
    u = d.cross(h).normalized()
    v = d.cross(u).normalized()
    return u, v


def cyl(acc, p1, p2, r, segs, mat, r2=None, caps=True, cap_mat=None):
    """Cylinder / frustum / cone (r2 = 0) between p1 and p2."""
    p1, p2 = Vector(p1), Vector(p2)
    r2 = r if r2 is None else r2
    u, v = basis(p2 - p1)
    ring = lambda c, rr: [c + (u * math.cos(2 * math.pi * i / segs) + v * math.sin(2 * math.pi * i / segs)) * rr
                          for i in range(segs)]
    a = ring(p1, r)
    o = len(acc.v)
    if r2 <= 1e-6:
        verts = a + [p2]
        faces = [(i, (i + 1) % segs, segs) for i in range(segs)]
        mats = [mat] * segs
        if caps:
            faces.append(tuple(reversed(range(segs))))
            mats.append(cap_mat or mat)
    else:
        b = ring(p2, r2)
        verts = a + b
        faces = [(i, (i + 1) % segs, segs + (i + 1) % segs, segs + i) for i in range(segs)]
        mats = [mat] * segs
        if caps:
            faces += [tuple(reversed(range(segs))), tuple(range(segs, 2 * segs))]
            mats += [cap_mat or mat] * 2
    acc.add([p[:] for p in verts], faces, mats)


def ico(acc, c, r, mat, sub=1, sz=1.0, jitter=0.0, rng=None):
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=sub, radius=r)
    verts = []
    for vt in bm.verts:
        p = vt.co.copy()
        if jitter and rng:
            p *= 1 + rng.uniform(-jitter, jitter)
        verts.append((c[0] + p.x, c[1] + p.y, c[2] + p.z * sz))
    faces = [[vt.index for vt in f.verts] for f in bm.faces]
    bm.free()
    acc.add(verts, faces, mat)


def prism(acc, prof, x0, x1, mats, cap_mat):
    """Extrude a closed (y, z) profile along X. mats: one key per profile edge."""
    n = len(prof)
    verts = [(x0, y, z) for y, z in prof] + [(x1, y, z) for y, z in prof]
    faces = [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    ms = list(mats)
    if cap_mat:
        faces += [tuple(reversed(range(n))), tuple(range(n, 2 * n))]
        ms += [cap_mat, cap_mat]
    acc.add(verts, faces, ms)


def loft(acc, ra, rb, mats, cap_b=None):
    n = len(ra)
    verts = [p[:] for p in ra] + [p[:] for p in rb]
    faces = [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    ms = list(mats)
    if cap_b:
        faces.append(tuple(range(n, 2 * n)))
        ms.append(cap_b)
    acc.add(verts, faces, ms)


def gable(acc, x0, x1, y0, y1, z0, z1, mat, over=0.3):
    """Pitched roof along X (ridge along X)."""
    ym = (y0 + y1) / 2
    prof = [(y0 - over, z0), (y1 + over, z0), (ym, z1)]
    prism(acc, prof, x0 - over, x1 + over, [mat] * 3, mat)


def coll(name):
    if name not in COLLS:
        c = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(c)
        COLLS[name] = c
    return COLLS[name]


def finish(acc, name, kit_role, label=None, props=None, smooth=35, cname="Kit"):
    keys = []
    for k in acc.m:
        if k not in keys:
            keys.append(k)
    me = bpy.data.meshes.new(name)
    me.from_pydata(acc.v, [], acc.f)
    me.polygons.foreach_set("material_index", [keys.index(k) for k in acc.m])
    me.update()
    bm = bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=1e-5)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(me)
    bm.free()
    for k in keys:
        me.materials.append(MAT[k])
    me.shade_smooth()
    me.set_sharp_from_angle(angle=math.radians(smooth))
    ob = bpy.data.objects.new(name, me)
    coll(cname).objects.link(ob)
    ob["kit_role"] = kit_role
    ob["part"] = name
    ob["label"] = label or name
    for k, v in (props or {}).items():
        ob[k] = v
    KIT.append(ob)
    return ob


# ============================================================ materials
def material(name, color, metallic=0.0, rough=0.5, emit=None, strength=0.0):
    m = bpy.data.materials.new(name)
    try:
        m.use_nodes = True
    except Exception:
        pass
    bsdf = next(n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (*color, 1)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = rough
    if emit:
        bsdf.inputs["Emission Color"].default_value = (*emit, 1)
        bsdf.inputs["Emission Strength"].default_value = strength
    m.diffuse_color = (*color, 1)
    return m


def make_materials():
    spec = {
        # passenger livery
        "red": ("loco_red", "#C8232C", 0.15, 0.35),
        "cream": ("coach_cream", "#EDE6D6", 0.1, 0.4),
        "navy": ("livery_navy", "#1D3557", 0.15, 0.38),
        "yellow": ("warning_yellow", "#F4B400", 0.05, 0.45),
        # freight livery
        "orange": ("freight_orange", "#E8701A", 0.15, 0.4),
        "black": ("freight_black", "#202226", 0.2, 0.5),
        "hopper": ("hopper_brown", "#6B4A35", 0.3, 0.6),
        "coal": ("coal", "#1A1A1A", 0.0, 0.95),
        "cont_a": ("container_blue", "#2367A8", 0.25, 0.5),
        "cont_b": ("container_green", "#2E7D4F", 0.25, 0.5),
        "cont_c": ("container_red", "#A33B2B", 0.25, 0.5),
        # shared vehicle parts
        "roof": ("roof_grey", "#5D646C", 0.4, 0.45),
        "under": ("underframe", "#26282C", 0.3, 0.6),
        "bogie": ("bogie_black", "#1B1C1F", 0.35, 0.55),
        "wheel": ("wheel_steel", "#8F959C", 0.85, 0.3),
        "glass": ("window_glass", "#14202C", 0.6, 0.08),
        "rubber": ("gangway_rubber", "#151515", 0.0, 0.85),
        "chrome": ("chrome", "#C9CED4", 1.0, 0.15),
        # lamps
        "head": ("headlamp", "#FFF6D8", 0.0, 0.2, "#FFF2C8", 6.0),
        "tail": ("taillamp", "#B0161C", 0.0, 0.3, "#FF2020", 3.0),
        "lamp_red": ("lamp_red", "#3A0A0A", 0.0, 0.3, "#FF2A2A", 0.0),
        "lamp_green": ("lamp_green", "#0A2A12", 0.0, 0.3, "#30FF6A", 0.0),
        "target": ("switch_target", "#2F8F46", 0.0, 0.5),
        # track & lineside
        "concrete": ("concrete", "#A6A29A", 0.0, 0.9),
        "steel": ("steel_dark", "#3A3D42", 0.5, 0.5),
        "galv": ("steel_galvanised", "#9BA2A8", 0.6, 0.45),
        # station
        "platform": ("platform_paving", "#B9B4AA", 0.0, 0.85),
        "edge": ("platform_edge", "#E9C21A", 0.0, 0.6),
        "canopy": ("canopy_teal", "#2F4858", 0.3, 0.45),
        "brick": ("brick", "#9C4A32", 0.0, 0.85),
        "plaster": ("plaster", "#E8DCC4", 0.0, 0.8),
        "tile": ("roof_tile", "#7E2F24", 0.0, 0.7),
        "wood": ("wood", "#8B5A2B", 0.0, 0.7),
        "sign": ("sign_board", "#1D3557", 0.1, 0.5),
        "light": ("lamp_glow", "#FFF4D0", 0.0, 0.3, "#FFE7A8", 2.0),
        # scenery
        "trunk": ("bark", "#5C3B22", 0.0, 0.9),
        "pine": ("foliage_pine", "#24502A", 0.0, 0.85),
        "leaf": ("foliage_oak", "#4C8C2B", 0.0, 0.8),
        "leaf2": ("foliage_bush", "#5E9B33", 0.0, 0.8),
        "rock": ("rock", "#7D7A75", 0.0, 0.92),
    }
    MAT.clear()
    for k, s in spec.items():
        name, col, met, rough = s[:4]
        emit = srgb(s[4]) if len(s) > 4 else None
        MAT[k] = material(name, srgb(col), met, rough, emit, s[5] if len(s) > 5 else 0.0)


# ============================================================ vehicles
def car_profile(w=BODY_W, zf=FLOOR_Z, zs=3.45, zt=4.12, n=7):
    """Closed body cross-section (y, z), counter-clockwise looking +X, with edge material keys."""
    pts = [(-w / 2, zf), (w / 2, zf), (w / 2, zs)]
    for i in range(1, n):
        a = math.pi * i / n
        pts.append((w / 2 * math.cos(a), zs + (zt - zs) * math.sin(a)))
    pts.append((-w / 2, zs))
    return pts


def edge_mats(prof, body, roof="roof", zroof=3.6):
    ms = []
    for i in range(len(prof)):
        a, b = prof[i], prof[(i + 1) % len(prof)]
        if a[1] < FLOOR_Z + 0.01 and b[1] < FLOOR_Z + 0.01:
            ms.append("under")
        elif a[1] > zroof and b[1] > zroof:
            ms.append(roof)
        else:
            ms.append(body)
    return ms


def both_sides(fn):
    for s in (1, -1):
        fn(s)


def wheelset(acc, x):
    for s in (1, -1):
        y = s * GAUGE / 2
        cyl(acc, (x, y - 0.07, WHEEL_R), (x, y + 0.07, WHEEL_R), WHEEL_R, 14, "wheel")
        cyl(acc, (x, y + s * 0.07, WHEEL_R), (x, y + s * 0.11, WHEEL_R), WHEEL_R * 0.55, 10, "bogie")
    cyl(acc, (x, -GAUGE / 2, WHEEL_R), (x, GAUGE / 2, WHEEL_R), 0.08, 8, "steel")


def bogie(acc, xc, wb=2.6):
    for x in (xc - wb / 2, xc + wb / 2):
        wheelset(acc, x)
    both_sides(lambda s: bx(acc, xc - wb / 2 - 0.55, xc + wb / 2 + 0.55, s * 0.86, s * 1.06, 0.32, 0.82, "bogie"))
    bx(acc, xc - 0.45, xc + 0.45, -0.9, 0.9, 0.6, 0.95, "bogie")
    for s in (1, -1):  # springs / dampers
        for x in (xc - wb / 2, xc + wb / 2):
            cyl(acc, (x, s * 1.11, 0.4), (x, s * 1.11, 0.85), 0.09, 8, "yellow")


def buffers(acc, xe, sign):
    for s in (1, -1):
        cyl(acc, (xe, s * 0.88, 1.05), (xe + sign * 0.42, s * 0.88, 1.05), 0.1, 10, "steel")
        cyl(acc, (xe + sign * 0.42, s * 0.88, 1.05), (xe + sign * 0.48, s * 0.88, 1.05), 0.2, 12, "chrome")
    bx(acc, xe, xe + sign * 0.5, -0.15, 0.15, 0.92, 1.14, "steel")


def window_row(acc, x0, x1, z0, z1, w=1.25, gap=0.55, pad=0.02):
    n = int((x1 - x0 + gap) // (w + gap))
    span = n * w + (n - 1) * gap
    xs = x0 + (x1 - x0 - span) / 2
    for i in range(n):
        a = xs + i * (w + gap)
        both_sides(lambda s: bx(acc, a, a + w, s * (BODY_W / 2 - 0.01), s * (BODY_W / 2 + pad), z0, z1, "glass"))


def build_loco(name, body, stripe, label, length=19.0, freight=False):
    a = Acc()
    L2 = length / 2
    xn = L2 - 2.3          # start of the nose
    prof = car_profile()
    prism(a, prof, -L2 + 0.25, xn, edge_mats(prof, body), body)
    # nose: loft to a narrower, lower, raked front
    zw = 2.55

    def nose_pt(y, z):
        zz = z if z <= zw else zw + (z - zw) * 0.42
        return Vector((L2 - 0.05, y * 0.9, zz))

    ra = [Vector((xn, y, z)) for y, z in prof]
    rb = [nose_pt(y, z) for y, z in prof]
    nm = []
    for i in range(len(prof)):
        p, q = prof[i], prof[(i + 1) % len(prof)]
        nm.append("glass" if p[1] > zw + 0.3 and q[1] > zw + 0.3 else ("under" if p[1] < FLOOR_Z + 0.01 and q[1] < FLOOR_Z + 0.01 else body))
    loft(a, ra, rb, nm, cap_b=body)
    # nose details: stripe chevron, headlights, marker lamps, horn
    bx(a, L2 - 0.08, L2 + 0.0, -1.2, 1.2, 1.45, 1.95, stripe)
    for s in (1, -1):
        cyl(a, (L2 - 0.05, s * 0.95, 2.15), (L2 + 0.04, s * 0.95, 2.15), 0.16, 12, "chrome")
        cyl(a, (L2 + 0.0, s * 0.95, 2.15), (L2 + 0.05, s * 0.95, 2.15), 0.12, 12, "head")
        cyl(a, (L2 - 0.05, s * 0.6, 2.15), (L2 + 0.03, s * 0.6, 2.15), 0.07, 8, "tail")
    cyl(a, (L2 - 0.15, 0, 2.48), (L2 + 0.02, 0, 2.48), 0.13, 12, "head")
    # side stripes and cab windows
    both_sides(lambda s: bx(a, -L2 + 0.25, xn, s * (BODY_W / 2), s * (BODY_W / 2 + 0.02), 1.45, 1.75, stripe))
    both_sides(lambda s: bx(a, xn - 1.5, xn - 0.25, s * (BODY_W / 2 - 0.01), s * (BODY_W / 2 + 0.025), 2.55, 3.25, "glass"))
    both_sides(lambda s: bx(a, xn - 2.4, xn - 1.75, s * (BODY_W / 2 - 0.01), s * (BODY_W / 2 + 0.02), 1.4, 3.1, "under"))  # cab door
    # engine room louvres
    for i in range(6):
        x = -L2 + 1.8 + i * 1.6
        both_sides(lambda s: bx(a, x, x + 1.0, s * (BODY_W / 2), s * (BODY_W / 2 + 0.03), 2.3, 3.05, "under"))
    # roof: radiator fans, exhaust, horn
    bx(a, -L2 + 1.0, -L2 + 5.2, -1.05, 1.05, 4.0, 4.25, "under")
    for x in (-L2 + 2.0, -L2 + 4.2):
        cyl(a, (x, 0, 4.25), (x, 0, 4.3), 0.75, 16, "steel")
    cyl(a, (-1.0, 0.3, 4.0), (-1.0, 0.3, 4.45), 0.18, 10, "black" if not freight else "under")
    for s in (1, -1):
        cyl(a, (xn - 0.6, s * 0.25, 4.1), (xn - 0.1, s * 0.25, 4.18), 0.06, 8, "chrome", r2=0.11)
    # rear cap: tail lamps
    for s in (1, -1):
        cyl(a, (-L2 + 0.25, s * 0.95, 2.0), (-L2 + 0.16, s * 0.95, 2.0), 0.1, 10, "tail")
    # underframe, fuel tank, bogies, buffers, steps
    bx(a, -L2 + 0.1, L2 - 0.1, -1.42, 1.42, 0.98, FLOOR_Z, "under")
    bx(a, -3.0, 3.0, -1.1, 1.1, 0.45, 0.98, "black" if freight else "under")
    bx(a, L2 - 0.6, L2 - 0.05, -1.25, 1.25, 0.25, 0.98, stripe)  # snowplough
    bogie_x = L2 - 4.4
    bogie(a, bogie_x)
    bogie(a, -bogie_x)
    buffers(a, L2 - 0.1, 1)
    buffers(a, -L2 + 0.1, -1)
    for x in (xn - 2.3, -L2 + 0.5):
        both_sides(lambda s: bx(a, x, x + 0.5, s * 1.35, s * 1.5, 0.55, 0.62, "yellow"))
    finish(a, name, "vehicle", label, {"length": length + 0.96, "bogie_x": bogie_x})


def build_coach(name="coach", length=22.0):
    a = Acc()
    L2 = length / 2
    prof = car_profile()
    prism(a, prof, -L2 + 0.3, L2 - 0.3, edge_mats(prof, "cream"), "cream")
    both_sides(lambda s: bx(a, -L2 + 0.3, L2 - 0.3, s * (BODY_W / 2), s * (BODY_W / 2 + 0.02), 1.3, 2.0, "navy"))
    both_sides(lambda s: bx(a, -L2 + 0.3, L2 - 0.3, s * (BODY_W / 2), s * (BODY_W / 2 + 0.02), 3.35, 3.45, "red"))
    window_row(a, -L2 + 2.6, L2 - 2.6, 2.3, 3.15)
    for x in (-L2 + 1.0, L2 - 2.0):  # doors
        both_sides(lambda s: bx(a, x, x + 1.0, s * (BODY_W / 2 - 0.01), s * (BODY_W / 2 + 0.03), 1.25, 3.2, "navy"))
        both_sides(lambda s: bx(a, x + 0.2, x + 0.8, s * (BODY_W / 2), s * (BODY_W / 2 + 0.04), 2.45, 3.0, "glass"))
    for sgn in (1, -1):  # gangways
        bx(a, sgn * (L2 - 0.3), sgn * (L2 + 0.1), -0.65, 0.65, 1.2, 3.5, "rubber")
        bx(a, sgn * (L2 - 0.35), sgn * (L2 - 0.3), -1.3, 1.3, 1.2, 3.6, "cream")
    # roof vents
    for x in (-6.0, 0.0, 6.0):
        bx(a, x - 0.8, x + 0.8, -0.5, 0.5, 4.08, 4.25, "roof")
    bx(a, -L2 + 0.4, L2 - 0.4, -1.42, 1.42, 0.98, FLOOR_Z, "under")
    bx(a, -4.0, 4.0, -1.0, 1.0, 0.55, 0.98, "under")
    bogie_x = L2 - 3.6
    bogie(a, bogie_x)
    bogie(a, -bogie_x)
    buffers(a, L2 - 0.1, 1)
    buffers(a, -L2 + 0.1, -1)
    finish(a, name, "vehicle", "Passenger coach", {"length": length + 0.96, "bogie_x": bogie_x})


def flat_frame(a, L2):
    bx(a, -L2 + 0.2, L2 - 0.2, -1.4, 1.4, 1.0, 1.25, "under")
    both_sides(lambda s: bx(a, -L2 + 0.2, L2 - 0.2, s * 1.4, s * 1.45, 0.85, 1.25, "black"))


def build_hopper(length=14.0):
    a = Acc()
    L2 = length / 2
    flat_frame(a, L2)
    # hopper body: trapezoid section, sloped ends
    top, bot = 3.9, 1.25
    prof = [(-1.45, 1.6), (1.45, 1.6), (1.45, top), (-1.45, top)]
    prism(a, prof, -L2 + 1.4, L2 - 1.4, ["hopper"] * 4, "hopper")
    for sgn in (1, -1):
        ra = [Vector((sgn * (L2 - 1.4), y, z)) for y, z in prof]
        rb = [Vector((sgn * (L2 - 0.4), y, z if z > 2 else 3.3)) for y, z in prof]
        loft(a, ra, rb, ["hopper"] * 4, cap_b="hopper")
    for i in range(5):  # side ribs
        x = -L2 + 2.0 + i * (length - 4.0) / 4
        both_sides(lambda s: bx(a, x - 0.08, x + 0.08, s * 1.45, s * 1.52, 1.6, top, "black"))
    # discharge chutes
    for x in (-2.5, 2.5):
        cyl(a, (x, 0, 1.6), (x, 0, 0.9), 0.9, 4, "hopper", r2=0.35)
    # coal heap
    heap = [(-1.38, top - 0.05), (1.38, top - 0.05), (0.9, top + 0.35), (0.0, top + 0.5), (-0.9, top + 0.35)]
    prism(a, heap, -L2 + 1.0, L2 - 1.0, ["coal"] * 5, "coal")
    bogie_x = L2 - 2.4
    bogie(a, bogie_x, wb=2.0)
    bogie(a, -bogie_x, wb=2.0)
    buffers(a, L2 - 0.1, 1)
    buffers(a, -L2 + 0.1, -1)
    finish(a, "wagon_hopper", "vehicle", "Coal hopper", {"length": length + 0.96, "bogie_x": bogie_x})


def container(a, x0, x1, mat):
    bx(a, x0, x1, -1.22, 1.22, 1.27, 3.86, mat)
    n = int((x1 - x0) / 0.32)
    for i in range(1, n):  # corrugation ribs
        x = x0 + i * (x1 - x0) / n
        both_sides(lambda s: bx(a, x - 0.04, x + 0.04, s * 1.22, s * 1.26, 1.32, 3.8, mat))
    bx(a, x1, x1 + 0.03, -1.15, 1.15, 1.35, 3.78, "steel")  # door end


def build_container_wagon(length=14.0):
    a = Acc()
    L2 = length / 2
    flat_frame(a, L2)
    container(a, -L2 + 0.4, -0.15, "cont_a")
    container(a, 0.15, L2 - 0.4, "cont_b")
    bogie_x = L2 - 2.4
    bogie(a, bogie_x, wb=2.0)
    bogie(a, -bogie_x, wb=2.0)
    buffers(a, L2 - 0.1, 1)
    buffers(a, -L2 + 0.1, -1)
    finish(a, "wagon_container", "vehicle", "Container flat", {"length": length + 0.96, "bogie_x": bogie_x})


# ============================================================ track & lineside
def build_sleeper():
    a = Acc()
    bx(a, -0.12, 0.12, -1.3, 1.3, -RAIL_H - 0.2, -RAIL_H, "concrete")
    for s in (1, -1):  # rail base plates / clips
        bx(a, -0.09, 0.09, s * (GAUGE / 2) - 0.12, s * (GAUGE / 2) + 0.12, -RAIL_H, -RAIL_H + 0.02, "steel")
    finish(a, "sleeper", "track", "Concrete sleeper", {"spacing": 0.65})


def build_signal():
    a = Acc()
    bx(a, -0.4, 0.4, -0.4, 0.4, -0.2, 0.15, "concrete")
    cyl(a, (0, 0, 0.15), (0, 0, 4.6), 0.09, 10, "steel")
    bx(a, -0.18, 0.18, -0.32, 0.32, 3.55, 5.0, "black")   # head
    bx(a, -0.2, 0.2, -0.6, 0.6, 3.45, 3.55, "black")      # backplate foot
    for z, m in ((4.62, "lamp_red"), (4.0, "lamp_green")):
        cyl(a, (-0.18, 0, z), (-0.24, 0, z), 0.16, 14, m)
        cyl(a, (-0.18, 0, z + 0.05), (-0.5, 0, z + 0.05), 0.2, 12, "black", r2=0.2, caps=False)  # visor (open tube)
    # ladder + cage hint
    cyl(a, (0.25, -0.2, 0.15), (0.25, -0.2, 3.5), 0.025, 6, "galv")
    cyl(a, (0.25, 0.2, 0.15), (0.25, 0.2, 3.5), 0.025, 6, "galv")
    finish(a, "signal", "lineside", "Block signal")


def build_switch_stand():
    a = Acc()
    bx(a, -0.35, 0.35, -0.35, 0.35, -0.25, 0.2, "concrete")
    bx(a, -0.25, 0.25, -0.2, 0.2, 0.2, 0.75, "steel")
    cyl(a, (0, 0, 0.75), (0, 0, 2.0), 0.05, 8, "steel")
    cyl(a, (-0.02, 0, 2.05), (0.02, 0, 2.05), 0.35, 16, "target")  # target disc faces the train (+-X)
    cyl(a, (0.0, 0, 1.6), (0.0, 0, 1.72), 0.11, 10, "light")
    cyl(a, (0.25, 0.0, 0.6), (0.9, 0.0, 1.0), 0.04, 6, "yellow")  # throw lever
    finish(a, "switch_stand", "lineside", "Switch stand")


def build_station():
    a = Acc()
    L2, e, depth = 60.0, PLATFORM_EDGE, 7.0
    bx(a, -L2, L2, e + 0.05, e + depth, -0.6, PLATFORM_Z, "platform")
    bx(a, -L2, L2, e, e + 0.05, -0.6, PLATFORM_Z - 0.05, "concrete")
    bx(a, -L2, L2, e + 0.05, e + 0.5, PLATFORM_Z, PLATFORM_Z + 0.01, "edge")
    for sgn in (1, -1):  # ramps
        prof = [(e + 0.05, -0.6), (e + depth, -0.6), (e + depth, PLATFORM_Z), (e + 0.05, PLATFORM_Z)]
        ra = [Vector((sgn * L2, y, z)) for y, z in prof]
        rb = [Vector((sgn * (L2 + 6), y, min(z, -0.3))) for y, z in prof]
        loft(a, ra, rb, ["platform"] * 4, cap_b="platform")
    # canopy
    cy, c0, c1 = e + 4.2, -36.0, 36.0
    x = c0
    while x <= c1 + 1e-6:
        cyl(a, (x, cy, PLATFORM_Z), (x, cy, PLATFORM_Z + 4.0), 0.12, 10, "canopy")
        bx(a, x - 0.1, x + 0.1, e + 0.8, e + depth - 0.4, PLATFORM_Z + 3.9, PLATFORM_Z + 4.1, "canopy")
        x += 8.0
    prof = [(e + 0.6, PLATFORM_Z + 4.05), (e + depth - 0.2, PLATFORM_Z + 4.55),
            (e + depth - 0.2, PLATFORM_Z + 4.75), (e + 0.6, PLATFORM_Z + 4.25)]
    prism(a, prof, c0 - 2, c1 + 2, ["roof", "canopy", "canopy", "canopy"], "canopy")
    # lamps along canopy edge
    for i in range(10):
        x = c0 + 1 + i * (c1 - c0 - 2) / 9
        bx(a, x - 0.5, x + 0.5, e + 1.0, e + 1.2, PLATFORM_Z + 3.85, PLATFORM_Z + 3.95, "light")
    # station building behind the platform
    b0, b1, by0, by1, bh = -14.0, 14.0, e + depth, e + depth + 8.0, 5.2
    bx(a, b0, b1, by0, by1, -0.6, PLATFORM_Z + bh, "brick")
    bx(a, b0 - 0.1, b1 + 0.1, by0 - 0.05, by1 + 0.05, PLATFORM_Z + bh - 0.35, PLATFORM_Z + bh, "plaster")
    gable(a, b0, b1, by0, by1, PLATFORM_Z + bh, PLATFORM_Z + bh + 3.0, "tile", over=0.5)
    for i in range(6):
        x = b0 + 2.5 + i * 4.6
        if i in (2, 3):
            bx(a, x, x + 2.0, by0 - 0.04, by0 + 0.02, PLATFORM_Z, PLATFORM_Z + 2.8, "wood")
        else:
            bx(a, x, x + 1.6, by0 - 0.04, by0 + 0.02, PLATFORM_Z + 1.0, PLATFORM_Z + 3.2, "glass")
            bx(a, x - 0.1, x + 1.7, by0 - 0.12, by0, PLATFORM_Z + 0.9, PLATFORM_Z + 1.0, "plaster")
    cyl(a, (0, by0 - 0.1, PLATFORM_Z + 4.0), (0, by0 - 0.2, PLATFORM_Z + 4.0), 0.55, 20, "plaster")  # clock
    cyl(a, (0, by0 - 0.2, PLATFORM_Z + 4.0), (0, by0 - 0.22, PLATFORM_Z + 4.0), 0.45, 20, "cream")
    # name boards (viewer draws the name on top), benches, bins
    for x in (-30.0, 30.0):
        for s in (-0.5, 0.5):
            cyl(a, (x + s * 2.4, e + 3.0, PLATFORM_Z), (x + s * 2.4, e + 3.0, PLATFORM_Z + 2.6), 0.05, 6, "steel")
        bx(a, x - 1.6, x + 1.6, e + 2.96, e + 3.04, PLATFORM_Z + 2.3, PLATFORM_Z + 3.0, "sign")
    for x in (-24.0, -12.0, 12.0, 24.0, 44.0, -44.0):
        bx(a, x - 0.9, x + 0.9, e + 5.0, e + 5.45, PLATFORM_Z + 0.42, PLATFORM_Z + 0.5, "wood")
        bx(a, x - 0.9, x + 0.9, e + 5.4, e + 5.48, PLATFORM_Z + 0.5, PLATFORM_Z + 0.95, "wood")
        for dx in (-0.75, 0.75):
            bx(a, x + dx - 0.05, x + dx + 0.05, e + 5.0, e + 5.45, PLATFORM_Z, PLATFORM_Z + 0.42, "steel")
    for x in (-48.0, 48.0):
        cyl(a, (x, e + 1.5, PLATFORM_Z), (x, e + 1.5, PLATFORM_Z + 4.0), 0.07, 8, "steel")
        bx(a, x - 0.25, x + 0.25, e + 1.3, e + 1.7, PLATFORM_Z + 4.0, PLATFORM_Z + 4.15, "light")
    # fence at the back of the platform (outside the building)
    for x0, x1 in ((-L2, b0), (b1, L2)):
        bx(a, x0, x1, e + depth - 0.06, e + depth, PLATFORM_Z + 0.9, PLATFORM_Z + 1.0, "navy")
        x = x0
        while x <= x1:
            bx(a, x - 0.03, x + 0.03, e + depth - 0.06, e + depth, PLATFORM_Z, PLATFORM_Z + 1.0, "navy")
            x += 2.0
    finish(a, "station", "station", "Station",
           {"length": 2 * L2, "platform_edge": e, "platform_z": PLATFORM_Z, "sign_x": 30.0,
            "sign_y": e + 3.05, "sign_z": PLATFORM_Z + 2.65})


# ============================================================ scenery
def build_scenery():
    rng = random.Random(7)
    a = Acc()
    cyl(a, (0, 0, 0), (0, 0, 2.0), 0.28, 7, "trunk", r2=0.2)
    for i, (z, r, h) in enumerate(((1.4, 2.6, 3.6), (3.3, 2.1, 3.2), (5.0, 1.5, 2.8))):
        cyl(a, (0, 0, z), (0, 0, z + h), r, 9, "pine", r2=0.0)
    finish(a, "tree_pine", "scenery", "Pine", {"height": 7.8})

    a = Acc()
    cyl(a, (0, 0, 0), (0, 0, 3.0), 0.35, 7, "trunk", r2=0.24)
    ico(a, (0, 0, 4.6), 2.6, "leaf", sub=1, sz=0.85, jitter=0.12, rng=rng)
    ico(a, (1.3, 0.6, 4.0), 1.7, "leaf", sub=1, jitter=0.12, rng=rng)
    ico(a, (-1.1, -0.8, 4.2), 1.8, "leaf", sub=1, jitter=0.12, rng=rng)
    finish(a, "tree_oak", "scenery", "Oak", {"height": 7.0}, smooth=60)

    a = Acc()
    ico(a, (0, 0, 0.5), 0.9, "leaf2", sub=1, sz=0.7, jitter=0.15, rng=rng)
    ico(a, (0.7, 0.3, 0.4), 0.6, "leaf2", sub=1, sz=0.8, jitter=0.15, rng=rng)
    finish(a, "bush", "scenery", "Bush", smooth=60)

    a = Acc()
    ico(a, (0, 0, 0.3), 1.0, "rock", sub=1, sz=0.6, jitter=0.25, rng=rng)
    finish(a, "rock", "scenery", "Rock", smooth=20)

    a = Acc()
    bx(a, -4.0, 4.0, -3.0, 3.0, 0, 3.0, "plaster")
    gable(a, -4.0, 4.0, -3.0, 3.0, 3.0, 5.2, "tile", over=0.35)
    bx(a, 1.8, 2.5, -1.0, -0.3, 4.0, 5.6, "brick")  # chimney
    for x in (-2.6, 1.2):
        both_sides(lambda s: bx(a, x, x + 1.2, s * 3.0, s * 3.04, 1.2, 2.3, "glass"))
    bx(a, -0.5, 0.5, -3.04, -3.0, 0, 2.1, "wood")
    finish(a, "house", "scenery", "House")


# ============================================================ report / export
def tri_count(ob):
    me = ob.data
    me.calc_loop_triangles()
    return len(me.loop_triangles)


def export_glb(path):
    bpy.ops.object.select_all(action="DESELECT")
    for o in KIT:
        o.select_set(True)
    bpy.context.view_layer.objects.active = KIT[0]
    bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", export_extras=True, export_apply=True,
                              export_cameras=False, export_lights=False, use_selection=True,
                              export_yup=True, export_draco_mesh_compression_enable=False)
    bpy.ops.object.select_all(action="DESELECT")


# ============================================================ preview (not exported)
def dup(name, loc, rz=0.0):
    o = bpy.data.objects[name].copy()
    o.location = loc
    o.rotation_euler = (0, 0, rz)
    coll("Preview").objects.link(o)
    return o


def preview_scene():
    p = coll("Preview")
    # ground + two straight tracks along X (track 1 at y = 0, track 2 at y = -4.5)
    rail = Acc()
    for yc in (0.0, -4.5):
        for s in (1, -1):
            y = yc + s * GAUGE / 2
            bx(rail, -160, 160, y - 0.035, y + 0.035, -RAIL_H, 0, "wheel")
        prof = [(yc - 2.2, -0.75), (yc + 2.2, -0.75), (yc + 1.5, -RAIL_H - 0.2), (yc - 1.5, -RAIL_H - 0.2)]
        prism(rail, prof, -160, 160, ["rock"] * 4, "rock")
    finish(rail, "preview_rails", "preview", cname="Preview")
    KIT.pop()
    x = -150.0
    while x < 150:
        for yc in (0.0, -4.5):
            dup("sleeper", (x, yc, 0))
        x += 0.65
    me = bpy.data.meshes.new("ground")
    me.from_pydata([(-400, -300, -0.75), (400, -300, -0.75), (400, 300, -0.75), (-400, 300, -0.75)], [], [(0, 1, 2, 3)])
    g = bpy.data.objects.new("ground", me)
    gm = material("preview_ground", srgb("#6F8F4E"), 0, 0.95)
    me.materials.append(gm)
    p.objects.link(g)
    # passenger train at the station on track 1, freight on track 2
    dup("station", (0, 0, 0))
    lens = {o.name: o["length"] for o in KIT if o.get("kit_role") == "vehicle"}
    x = 40.0
    for name in ("loco_passenger", "coach", "coach", "coach"):
        x -= lens[name] / 2
        dup(name, (x, 0, 0))
        x -= lens[name] / 2
    x = 75.0
    for name in ("loco_freight", "wagon_hopper", "wagon_container", "wagon_hopper", "wagon_container"):
        x -= lens[name] / 2
        dup(name, (x, -4.5, 0))
        x -= lens[name] / 2
    dup("signal", (62, -2.4, -0.2), math.pi)
    dup("signal", (62, -7.0, -0.2), math.pi)
    dup("switch_stand", (85, -7.2, -0.2))
    rng = random.Random(3)
    for i in range(70):
        xx, yy = rng.uniform(-200, 200), rng.choice((-1, 1)) * rng.uniform(25, 160)
        nm = rng.choice(("tree_pine", "tree_pine", "tree_oak", "bush", "rock"))
        dup(nm, (xx, yy, -0.75), rng.uniform(0, 6.28))
    dup("house", (-40, -40, -0.75), 0.4)
    dup("house", (70, 45, -0.75), -0.2)


def build_world():
    scene = bpy.context.scene
    world = bpy.data.worlds.new("Sky")
    scene.world = world
    nt = world.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    sky = nt.nodes.new("ShaderNodeTexSky")
    for t in ("MULTIPLE_SCATTERING", "SINGLE_SCATTERING", "NISHITA", "HOSEK_WILKIE"):
        try:
            sky.sky_type = t
            break
        except Exception:
            continue
    sun_dir = Vector((0.5, -0.6, 0.62)).normalized()
    try:
        sky.sun_disc = False
        sky.sun_elevation = math.asin(sun_dir.z)
        sky.sun_rotation = math.atan2(sun_dir.x, sun_dir.y)
    except Exception:
        pass
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = 0.25
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(sky.outputs[0], bg.inputs["Color"])
    nt.links.new(bg.outputs[0], out.inputs["Surface"])
    sun = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    sun.data.energy = 5.0
    sun.data.angle = math.radians(1.5)
    sun.rotation_mode = "QUATERNION"
    sun.rotation_quaternion = (-sun_dir).to_track_quat("-Z", "Y")
    coll("Preview").objects.link(sun)


def camera(name, loc, target, lens=35):
    cam = bpy.data.objects.new(name, bpy.data.cameras.new(name))
    cam.data.lens = lens
    cam.data.clip_end = 3000
    cam.location = loc
    cam.rotation_mode = "QUATERNION"
    cam.rotation_quaternion = (Vector(target) - Vector(loc)).to_track_quat("-Z", "Y")
    coll("Preview").objects.link(cam)
    return cam


def setup_render(samples):
    scene = bpy.context.scene
    for eng in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = eng
            break
        except Exception:
            continue
    scene.render.resolution_x, scene.render.resolution_y = 1600, 900
    e = scene.eevee
    for attr, val in (("taa_render_samples", samples), ("use_raytracing", True), ("use_shadows", True)):
        try:
            setattr(e, attr, val)
        except Exception:
            pass
    try:
        scene.view_settings.view_transform = "AgX"
        scene.view_settings.look = "AgX - Medium High Contrast"
    except Exception:
        pass


# ============================================================ main
def main():
    t0 = time.time()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    make_materials()
    build_loco("loco_passenger", "red", "yellow", "Passenger locomotive")
    build_loco("loco_freight", "orange", "black", "Freight locomotive", length=20.0, freight=True)
    build_coach()
    build_hopper()
    build_container_wagon()
    build_sleeper()
    build_signal()
    build_switch_stand()
    build_station()
    build_scenery()
    for o in KIT:
        assert o.parent is None and tuple(o.scale) == (1, 1, 1)
        extra = {k: (round(o[k], 3) if isinstance(o[k], float) else o[k]) for k in o.keys() if k not in ("label",)}
        print(f"KIT: {o.name:16s} tris={tri_count(o):6d} {extra}")
    glb = os.path.join(OUT, "train_kit.glb")
    export_glb(glb)
    print(f"KIT: exported {len(KIT)} objects -> {glb} ({os.path.getsize(glb) / 1e6:.2f} MB) in {time.time() - t0:.1f}s")

    render = "--no-render" not in ARGV
    if render or "--save-blend" in ARGV:
        preview_scene()
        coll("Kit").hide_render = True
        build_world()
        setup_render(int(arg("--samples", 48)))
        cams = {
            "train_kit_preview": camera("Cam_Overview", (95, -42, 16), (5, -2, 1.5), 30),
            "train_kit_preview_nose": camera("Cam_Nose", (52, 7.5, 3.4), (37, 0, 2.0), 30),
        }
        if render:
            scene = bpy.context.scene
            for nm, cam in cams.items():
                t1 = time.time()
                scene.camera = cam
                scene.render.filepath = os.path.join(OUT, nm + ".png")
                bpy.ops.render.render(write_still=True)
                print(f"KIT: rendered {nm} in {time.time() - t1:.1f}s")
    if "--save-blend" in ARGV:
        bpy.ops.wm.save_as_mainfile(filepath=os.path.join(OUT, "train_kit.blend"))
    print(f"KIT: total {time.time() - t0:.1f}s")


main()
