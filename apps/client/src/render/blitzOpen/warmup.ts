import * as T from 'three/webgpu';

// Three r175 gathers its draw list synchronously on an initialized renderer,
// skipping invisible and culled meshes. Enter the existing compile guard
// while the field and pooled effects are eligible, then immediately restore
// them, even when compilation rejects or a new map supersedes this load.
export function compileField(
  field: T.Group,
  pools: T.Group[],
  player: T.Group | null,
  compile: () => Promise<boolean>,
): Promise<boolean> {
  const visible: T.Object3D[] = [],
    culled: T.Mesh[] = [];
  const include = (node: T.Object3D) => {
    if (!node.visible) {
      visible.push(node);
      node.visible = true;
    }
    if (node instanceof T.Mesh && node.frustumCulled) {
      culled.push(node);
      node.frustumCulled = false;
    }
  };
  try {
    include(field);
    field.traverseVisible(include);
    for (const pool of pools) pool.traverse(include);
    if (player) {
      player.traverseVisible(include);
      field.add(player);
    }
    return compile();
  } finally {
    if (player) field.remove(player);
    for (const mesh of culled) mesh.frustumCulled = true;
    for (const node of visible) node.visible = false;
  }
}
