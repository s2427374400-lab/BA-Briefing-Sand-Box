// 住宅、乡村、商场、厂房、在建、砌石、筒仓和箱体分别绘制，未分类杂物不画窗。
// 负号表示低于主屋面的附属体块，保留外墙，但屋顶只画收边。
const STYLES: Record<string, number> = {
  panel: 1, brick: 1, village: 2, commercial: 3, industrial: 4, farm: 4,
};

function surface(cls: string, shape: string, name: string) {
  if (shape === "cyl" && cls === "silo") return 7;
  if (shape !== "box") return 0;
  if (/^Building_construction/i.test(name)) return 5;
  if (/^Dom_Sovetov/i.test(name)) return 1;
  if (cls === "church" || /^(temple|[СC]astle|Wall_|Tower_)/i.test(name)) return 6;
  if (/^(station|Air_(Admin|Terminal|Control_Tower))/i.test(name)) return 3;
  if (/^Barrak/i.test(name)) return 1;
  if (/Hangar|Warehouse|^NPP$/i.test(name)) return 4;
  if (cls === "container" || /^(Bunker|Air_Bastion)$/i.test(name)) return 8;
  return STYLES[cls] ?? 0;
}

export function facadeStyle(cls: string, shape: string, boxes: number[][], index: number, name = "") {
  const style = surface(cls, shape, name);
  if (!style) return 0;
  const box = boxes[index];
  const below = boxes.some(other => other[1] + other[4] > box[1] + box[4] + 0.5);
  return below ? -style : style;
}

// 从地面或下层裙楼的屋面开始排窗。返回本体底部被遮住的高度。
export function wallBase(boxes: number[][], index: number, scaleY: number, ground: number) {
  const [x, y, z, width, h, depth] = boxes[index];
  let base = ground;
  for (const [cx, cy, cz, w, half, d] of boxes) {
    if (cy + half >= y + h - .5 || Math.abs(cx - x) > w || Math.abs(cz - z) > d) continue;
    // 完全在主楼内部的体块不会挡住外墙（如切尔尼亚霍夫斯克的在建楼）。
    if (Math.abs(cx - x) + w <= width && Math.abs(cz - z) + d <= depth) continue;
    base = Math.max(base, (cy + half) * scaleY);
  }
  return Math.max(0, Math.min(2 * h * scaleY, base - (y - h) * scaleY));
}

export const FACADE_VERTEX = /* glsl */ `
  // BoxGeometry 的每个面均有完整 UV。实例矩阵列长给出该面的实际宽高。
  vec3 dims = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vec2 span = abs(objectNormal.y) > .5 ? dims.xz : vec2(abs(objectNormal.x) > .5 ? dims.z : dims.x, dims.y);
  if (abs(facade.x) == 7. && abs(objectNormal.y) < .5) span.x = dims.x * 3.141593;
  vFaceUV = uv;
  if (abs(objectNormal.y) < .5) {
    span.y = max(.01, dims.y - facade.y);
    vFaceUV.y = (uv.y * dims.y - facade.y) / span.y;
  }
  vFace = vec4(span, day ? facade.x : 0., float(gl_InstanceID));
`;

export const FACADE_FRAG = /* glsl */ `
// 用屏幕像素做边缘过渡，细节不足一像素时逐渐回到纯色。
float inset(vec2 p, vec2 halfSize, vec2 px) {
  vec2 m = 1. - smoothstep(halfSize - .5 * px, halfSize + .5 * px, abs(p));
  return m.x * m.y;
}

vec3 miniatureRoof(vec3 roof, vec2 size, vec2 at, vec2 px, float style) {
  float pixel = max(px.x, px.y);
  vec2 edge = min(at, size - at);
  float border = min(edge.x, edge.y);
  float rim = 1. - smoothstep(.16 - pixel * .5, .38 + pixel * .5, border);
  vec3 c = roof * (1. - .38 * rim);
  if (vFace.z < 0.) return c;
  if (style == 7.) {
    float radial = length(at / size - .5);
    float ring = 1. - smoothstep(.005,.012 + pixel / size.x,abs(radial - .435));
    return roof * (1. - .32 * ring - .2 * (1. - smoothstep(.06,.085,radial)));
  }
  if (style == 5. || style == 8.) {
    vec2 gap = abs(fract(at / 7.) - .5);
    float seams = 1. - smoothstep(.015,.05 + pixel * .06,min(gap.x,gap.y));
    return c * (.83 - .20 * seams);
  }
  // 沿屋面长边排列屋脊、接缝和天窗。
  if (size.x < size.y) {
    size = size.yx;
    at = at.yx;
    px = px.yx;
  }
  vec2 p = at - size * .5;
  float fine = 1. - smoothstep(.16,.78,pixel);
  if (style == 2.) {
    float ridge = 1. - smoothstep(.06,.24 + px.y,abs(p.y));
    float tiles = cos(p.y * 13.) * (1. - smoothstep(.10,.25,px.y));
    return c * (1. + .095 * smoothstep(-px.y,px.y,p.y) - .07 - .25 * ridge + .065 * tiles);
  }
  float seam = abs(fract(at.y / 2.) - .5);
  c *= 1. - fine * .15 * (1. - smoothstep(.01,.05 + px.y * .25,seam));
  if (size.y < 8. || size.x < 12.) return c;
  if (style == 4.) {
    float bay = size.x / floor(size.x / 9.);
    vec2 skylight = vec2((fract(at.x / bay) - .5) * bay, p.y);
    float pane = inset(skylight, vec2(2.4,1.15),px);
    c = mix(c, vec3(.24,.34,.39), pane * .52);
  } else {
    // 固定到实例，不同楼顶的设备位置有变化，大型商场排列成组。
    vec2 offset = fract(vec2(.618,.381) * vFace.w + vec2(.27,.73)) - .5;
    vec2 vent = p - size * offset * vec2(.86,.64);
    if (style == 3. && size.x > 36.) {
      float bay = size.x / floor(size.x / 18.);
      vent.x = (fract(at.x / bay) - .5) * bay;
    }
    float curb = inset(vent - vec2(.36,-.45), vec2(2.1,1.42),px);
    float cap = inset(vent,vec2(1.95,1.31),px);
    c *= 1. - .53 * curb;
    c = mix(c, roof * .79, cap);
    float grille = .38 + .11 * cos(vent.x * 17.) * (1. - smoothstep(.08,.18,px.x));
    c *= 1. - grille * inset(vent,vec2(1.5,.9),px) * fine;
  }
  return c;
}

vec3 miniatureWall(vec3 wall, vec2 size, vec2 at, vec2 px, float style) {
  if (size.x < 4. || size.y < 2.8 || at.y < 0.) return wall * .82;
  if (style >= 7.) {
    float panel = abs(fract(at.y / 5.) - .5);
    float band = 1. - smoothstep(.012,.036 + px.y * .12,panel);
    float ripple = cos(at.x * 3.14) * (1. - smoothstep(.4,1.,px.x));
    return wall * (1. - .33 * band + (style == 8. ? .15 : .045) * ripple);
  }
  bool shed = style == 4.;
  vec2 pitch = shed ? vec2(6.5,size.y) : (style == 3. ? vec2(4.5,4.6) : vec2(4.2,3.8));
  if (style == 5.) pitch = vec2(6.3,4.6);
  if (style == 6.) pitch = vec2(6.5,7.);
  vec2 count = max(vec2(1.), floor(size / pitch + .5));
  vec2 cell = size / count;
  vec2 pixel = px / cell;
  vec2 grid = at / cell;
  vec2 p = fract(grid) - .5;
  float detail = 1. - smoothstep(.13,.46,max(pixel.x,pixel.y));
  // 中距离保留宽窗带的明暗，待窗格能占据多个像素后再显出细框。
  float rows = 1. - smoothstep(.25,.65,pixel.y);
  float strip = 1. - smoothstep(.18,.28 + .3 * pixel.y,abs(p.y));
  if (style == 5.) {
    float opening = inset(p,vec2(.40,.37),pixel);
    float mask = mix(.52, opening, 1. - smoothstep(.25,.65,max(pixel.x,pixel.y)));
    vec3 concrete = mix(wall, vec3(.64,.59,.52),.48);
    return concrete * (1. - .63 * mask);
  }
  // 安排窗带、窗框与窗下浅色挑檐。行数是模型比例提示，不是回放数据。
  float top = 1. - smoothstep(.06,.32 + px.y,size.y - at.y);
  vec3 c = wall * (1. - .35 * top - .19 * (1. - smoothstep(.2,1.1,at.y)));
  vec2 halfPane = shed ? vec2(.32,.107) : (style == 3. ? vec2(.39,.28) : vec2(.235,.235));
  if (style == 6.) halfPane = vec2(.13,.25);
  if (!shed) c *= 1. - (1. - detail) * (.135 + .26 * strip * rows);
  p.y -= shed ? .215 : .03;
  float frame = inset(p, halfPane + vec2(.041,.045), pixel);
  float pane = inset(p, halfPane, pixel);
  float light = fract(52.982 * fract(dot(floor(grid),vec2(.0671,.00584)) + vFace.w * .017));
  float sill = inset(p + vec2(0.,halfPane.y + .05),vec2(halfPane.x + .05,.026),pixel);
  c *= 1. - .32 * sill * detail;
  vec3 glass = mix(vec3(.045,.072,.089),vec3(.22,.31,.34),light * .72 + .24 * p.y);
  glass += vec3(.065,.08,.105) * smoothstep(.08,.15,p.y);
  float bar = (1. - smoothstep(.003,.018 + pixel.x * .5,abs(p.x))) * (1. - smoothstep(.018,.09,pixel.x));
  glass = mix(glass,vec3(.46,.48,.46),bar);
  c = mix(c,vec3(.74,.70,.61),frame * detail * .65);
  return mix(c,glass,pane * detail);
}

vec3 miniatureFinish(vec3 paint) {
  vec2 size = vFace.xy;
  vec2 at = vFaceUV * size;
  vec2 px = max(fwidth(at),vec2(.0001));
  float detail = 1. - smoothstep(.55,2.1,max(px.x,px.y));
  if (vUp < .5) {
    // 即便单扇窗小于一个像素，大楼整体仍应保有体积感。
    float visible = min(size.x / px.x, size.y / px.y);
    detail = max(detail, smoothstep(3.,11.,visible));
  }
  if (vFace.z == 0. || detail <= 0.) return paint;
  float style = abs(vFace.z);
  vec3 result = vUp > .5 ? miniatureRoof(paint,size,at,px,style) : miniatureWall(paint,size,at,px,style);
  return mix(paint,result,detail);
}
`;
