import * as THREE from 'three';
import { BloomEffect, Effect, EffectComposer, EffectPass, RenderPass, SMAAEffect, SMAAPreset } from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { U } from './shared.ts';

/**
 * HDR scene -> ambient occlusion -> bloom -> exposure and AgX tone mapping with a light grade -> SMAA.
 * Exposure is applied inside the grade, after bloom, so the bloom threshold is divided by it each frame:
 * lit windows bloom at night as a bright sky does by day.
 */
const GRADE_FRAG = /* glsl */ `
uniform float uExposure, uVignette, uSat, uContrast;
uniform vec3 uLift;
// AgX (Troy Sobotka), as fitted by Benjamin Wrensch; the same curve three.js uses.
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x, x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 color) {
  const mat3 inM = mat3(0.856627153315983, 0.137318972929847, 0.11189821299995, 0.0951212405381588, 0.761241990602591, 0.0767994186031903, 0.0482516061458583, 0.101439036467562, 0.811302368396859);
  const mat3 outM = mat3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826, -0.11060664309660323, 1.157823702216272, -0.11060664309660294, -0.016493938717834573, -0.016493938717834257, 1.2519364065950405);
  const float minEv = -12.47393, maxEv = 4.026069;
  color = inM * max(color, 1e-10);
  color = clamp((log2(color) - minEv) / (maxEv - minEv), 0.0, 1.0);
  color = agxContrast(color);
  color = outM * color;
  return pow(max(color, 0.0), vec3(2.2));
}
void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 c = inputColor.rgb * uExposure;
  c = agx(c);
  // a gentle filmic grade: a touch more saturation and contrast than AgX's neutral base
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(l), c, uSat), 0.0);
  c = pow(c, vec3(uContrast)) + uLift;
  vec2 q = uv - 0.5;
  c *= 1.0 - uVignette * dot(q, q) * 1.6;
  outputColor = vec4(c, inputColor.a);
}`;

class GradeEffect extends Effect {
  constructor() {
    super('GradeEffect', GRADE_FRAG, {
      uniforms: new Map<string, THREE.Uniform>([
        ['uExposure', new THREE.Uniform(1)], ['uVignette', new THREE.Uniform(0.22)], ['uSat', new THREE.Uniform(1.2)],
        ['uContrast', new THREE.Uniform(1.07)], ['uLift', new THREE.Uniform(new THREE.Vector3(0.002, 0.002, 0.004))],
      ]),
    });
  }
}

export interface PostOptions { ao: 'full' | 'half' | 'off'; bloom: boolean; smaa: boolean }

export class Post {
  readonly composer: EffectComposer;
  private grade = new GradeEffect();
  private bloom: BloomEffect | null = null;

  constructor(private renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, opts: PostOptions) {
    this.composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0 });
    this.composer.addPass(new RenderPass(scene, camera));
    if (opts.ao !== 'off') {
      const ao = new N8AOPostPass(scene, camera, 1, 1);
      // a tight radius: contact shading where things meet, without the blotchy halos a wide one leaves
      ao.configuration.aoRadius = 2.4;
      ao.configuration.distanceFalloff = 1.0;
      ao.configuration.intensity = 2.0;
      ao.configuration.aoSamples = opts.ao === 'full' ? 12 : 8;
      ao.configuration.denoiseSamples = opts.ao === 'full' ? 8 : 6;
      ao.configuration.denoiseRadius = 8;
      ao.configuration.halfRes = opts.ao === 'half';
      ao.configuration.gammaCorrection = false;
      ao.configuration.color = new THREE.Color(0, 0, 0);
      this.composer.addPass(ao);
    }
    const effects: Effect[] = [];
    if (opts.bloom) {
      this.bloom = new BloomEffect({ mipmapBlur: true, intensity: 0.55, luminanceThreshold: 1, luminanceSmoothing: 0.4, radius: 0.7 });
      effects.push(this.bloom);
    }
    effects.push(this.grade);
    this.composer.addPass(new EffectPass(camera, ...effects));
    if (opts.smaa) this.composer.addPass(new EffectPass(camera, new SMAAEffect({ preset: SMAAPreset.HIGH })));
  }

  setSize(w: number, h: number) {
    this.composer.setSize(w, h, false);
  }

  render(dt: number) {
    const ev = U.uExposure.value;
    this.grade.uniforms.get('uExposure')!.value = ev;
    if (this.bloom) this.bloom.luminanceMaterial.threshold = 3.0 / ev;
    this.composer.render(dt);
  }

  dispose() {
    this.composer.dispose();
    void this.renderer;
  }
}
