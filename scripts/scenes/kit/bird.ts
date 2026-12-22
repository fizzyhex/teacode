/** A gliding bird, far off: two swept wings and hardly any body. */
import { blobs, type Pt } from "./path.ts";
import type { Group, Scene } from "./scene.ts";

export interface BirdShape {
  at: Pt;
  /** Wingtip to wingtip. */
  span: number;
  /** Degrees; positive dips the right wing. */
  bank?: number;
  /** How high the wrists are raised, 0..1. */
  lift?: number;
}

export function birds(scene: Scene, group: Group, flock: readonly BirdShape[], fill: string): void {
  const shapes = flock.map(({ at, span, bank = 0, lift = 0.5 }) => {
    const s = span / 2;
    const up = s * lift;
    const wing = (d: number): Pt[] => [
      [d * s, -up * 0.42],
      [d * s * 0.66, -up * 0.86],
      [d * s * 0.36, -up * 0.72],
      [d * s * 0.1, -up * 0.06],
    ];
    const under = (d: number): Pt[] => [
      [d * s * 0.09, s * 0.17],
      [d * s * 0.36, -up * 0.72 + s * 0.17],
      [d * s * 0.66, -up * 0.86 + s * 0.1],
    ];
    const outline: Pt[] = [...wing(-1), [0, s * 0.03], ...wing(1).reverse(), ...under(1).reverse(), [0, s * 0.25], ...under(-1)];
    const [c, n] = [Math.cos((bank * Math.PI) / 180), Math.sin((bank * Math.PI) / 180)];
    return outline.map(([x, y]): Pt => [at[0] + x * c - y * n, at[1] + x * n + y * c]);
  });
  scene.path(group, blobs(shapes), { fill });
}
