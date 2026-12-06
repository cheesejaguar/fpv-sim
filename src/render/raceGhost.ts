import { MeshBasicMaterial, type Mesh } from 'three';
import type { AppCtx } from '../app/context';
import { activeRaceGhost } from '../app/race';
import type { PreparedRaceGhost } from '../app/raceGhost';
import type { DroneBuild } from '../builder/derive';
import { R, REC } from '../worker/shared';
import { enuToThree, quatEnuToThree } from './coords';
import { buildDroneMesh, type DroneModel } from './droneMesh';

/** The ghost only lives in the rendered scene. It has no physics body or room pose. */
export class RaceGhostRenderer {
  private visual: { ghost: PreparedRaceGhost; build: DroneBuild; model: DroneModel } | null = null;
  private readonly rec = new Float64Array(REC);
  private readonly material = new MeshBasicMaterial({ color: 0x70dfff, transparent: true, opacity: 0.44, depthWrite: false });

  update(ctx: AppCtx, time: number | null) {
    const previous = this.visual;
    if (previous) {
      previous.model.root.visible = false;
      if (ctx.race.ghost !== previous.ghost || (!ctx.replay && ctx.build !== previous.build)) {
        previous.model.root.removeFromParent();
        previous.model.dispose();
        this.visual = null;
      }
    }
    if (time === null) return;
    const ghost = activeRaceGhost(ctx), start = ctx.race.ghostStart;
    if (!ghost || start === null) return;
    const elapsed = time - start;
    const track = ghost.track;
    if (elapsed < 0 || elapsed > track.passes[track.passes.length - 1]) return;

    if (!this.visual) {
      const build = ctx.build;
      const rotors = build.params.rotors.map((r) => ({ ...r.pos, dir: r.dir }));
      const model = buildDroneMesh(build.spec, build.info, rotors, build.info.cgMm);
      model.root.userData.gt = 'drone_other';
      model.root.traverse((o) => {
        const mesh = o as Mesh;
        if (mesh.isMesh) {
          mesh.material = this.material;
          mesh.castShadow = false;
          mesh.receiveShadow = false;
        }
      });
      this.visual = { ghost, build, model };
    }
    const root = this.visual.model.root;
    if (root.parent !== ctx.scene.scene) ctx.scene.scene.add(root);
    track.sample(elapsed, this.rec);
    const r = this.rec;
    enuToThree(r[R.px], r[R.py], r[R.pz], root.position);
    quatEnuToThree(r[R.qw], r[R.qx], r[R.qy], r[R.qz], root.quaternion);
    root.visible = true;
  }
}
