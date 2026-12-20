import * as THREE from "three";

// 归一化的树冠剖面。沿高度逐层收放半径，单株的尺寸与朝向仍取自原实例。
type Profile = [height: number, radius: number][];
const pine: Profile = [[.14,.08],[.20,1],[.48,.46],[.40,.80],[.68,.29],[.60,.56],[1,.015]];
const rounded: Profile = [[.22,.14],[.32,.72],[.53,.99],[.75,.91],[.91,.54],[1,.04]];

export function detailedCrown(kind: string) {
  const conifer = kind === "conifer";
  const profile = conifer ? pine : rounded;
  const sides = conifer ? 8 : 9;
  const pos: number[] = [], colors: number[] = [], indices: number[] = [];
  profile.forEach(([height, radius], j) => {
    for (let i = 0; i < sides; i++) {
      const t = i * 2 * Math.PI / sides + .17 * j;
      const r = radius * (.94 + .09 * Math.cos(3 * t + j)) * (kind === "birch" ? .75 : 1);
      const h = height + radius * .048 * Math.sin(4 * t + j);
      pos.push(r * Math.cos(t), kind === "bush" ? (h - .22) / .78 : h, r * Math.sin(t));
      const tier = conifer && (j === 3 || j === 5) ? 1.36 : 1;
      const lit = (.58 + .73 * height) * (1 + .15 * Math.sin(t * 3 + j)) * tier;
      colors.push(lit,lit,lit);
      if (j === 0) continue;
      const a = i + (j - 1) * sides, b = (i + 1) % sides + (j - 1) * sides;
      indices.push(a,a + sides,b, b,a + sides,b + sides);
    }
  });
  // 封住顶部和底部，避免从俯视角看到树冠中心的空洞。
  const last = (profile.length - 1) * sides;
  for (let i = 1; i < sides - 1; i++) {
    indices.push(0, i, i + 1, last, last + i + 1, last + i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  // 与已有的树干几何体合并时保持相同的属性布局。
  g.setAttribute("uv", new THREE.Float32BufferAttribute(new Float32Array(pos.length / 3 * 2), 2));
  return g.toNonIndexed();
}
