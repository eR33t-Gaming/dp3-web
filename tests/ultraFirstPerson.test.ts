import { describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Scene } from 'three/webgpu';
import { Dp3WebGpuEngine } from '../apps/client/src/render/engine.js';

// Use the real render path and shader graphs without requesting a graphics device.
function fixture() {
  let alpha = 0.75;
  const renderer = {
    autoClear: true,
    shadowMap: { enabled: false },
    getClearAlpha: () => alpha,
    setClearAlpha: (value: number) => { alpha = value; },
    clearDepth: vi.fn(),
    render: vi.fn(),
  };
  return Object.assign(Object.create(Dp3WebGpuEngine.prototype), {
    renderer, preset: 'ultra', ultraScanFrame: 1, computeFroxelsHealthy: false,
    skyDome: { visible: false }, hillaireSkyDome: { visible: false },
    scene: new Scene(), camera: new PerspectiveCamera(),
    viewmodelScene: new Scene(), viewmodelCamera: new PerspectiveCamera(62),
    viewmodelRoot: { visible: true }, syncViewmodelOverlayLights: vi.fn(),
    postProcessing: { render: vi.fn(() => expect(alpha).toBe(0)) },
  });
}

describe('first-person marker compositing', () => {
  it('uses one separate marker pass for both Ultra graphs', () => {
    const engine = fixture();
    const bloom = engine.getOrBuildUltraPost(false);
    const hands = engine.ultraHands;
    expect(bloom).toBeTruthy();
    expect(hands.scene).toBe(engine.viewmodelScene);
    expect(hands.camera).toBe(engine.viewmodelCamera);
    expect(engine.getOrBuildUltraPost(true)).toBeTruthy();
    expect(engine.ultraHands).toBe(hands);
    expect(engine.getOrBuildUltraPost(false)).toBe(bloom);
  });

  it('keeps the graded world on screen when the marker appears, hides and returns', () => {
    const engine = fixture();
    for (const visible of [true, false, true]) {
      engine.viewmodelRoot.visible = visible;
      engine.render();
      expect(engine.renderer.getClearAlpha()).toBe(0.75);
    }
    expect(engine.postProcessing.render).toHaveBeenCalledTimes(3);
    expect(engine.syncViewmodelOverlayLights).toHaveBeenCalledTimes(2);
    expect(engine.renderer.clearDepth).not.toHaveBeenCalled();
    expect(engine.renderer.render).not.toHaveBeenCalled();
  });

  it('restores clear alpha even on a failed frame', () => {
    const engine = fixture();
    engine.postProcessing.render.mockImplementation(() => { throw new Error('failed frame'); });
    expect(() => engine.render()).toThrow('failed frame');
    expect(engine.renderer.getClearAlpha()).toBe(0.75);
  });

  it.each(['esports', 'raw', 'warmup', 'fallback'])('preserves the direct overlay in %s', mode => {
    const engine = fixture();
    if (mode === 'warmup') engine.ultraPrewarming = true;
    else if (mode === 'fallback') engine.postProcessing = null;
    else engine.preset = mode;
    engine.render();
    expect(engine.renderer.render.mock.calls).toEqual([
      [engine.scene, engine.camera], [engine.viewmodelScene, engine.viewmodelCamera],
    ]);
    expect(engine.renderer.clearDepth).toHaveBeenCalledOnce();
    expect(engine.renderer.autoClear).toBe(true);
  });
});
