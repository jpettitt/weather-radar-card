// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import vm from 'vm';
import { Window } from 'happy-dom';
import configs, { bindLeafletGlobalPlugin } from '../rollup.config.js';

// #350: a classic script's top-level `const L` shadows window.L for every
// script on the page, and leaflet.markercluster reads a free `L`. A vm
// context runs scripts the way a page does: a `const L` in one script is
// seen by the next. Real Leaflet and markercluster on a happy-dom window;
// only the module loader is faked. (Node environment: under happy-dom's,
// the config can't read package.json through its URL.)

const require = createRequire(import.meta.url);
const LEAFLET = require.resolve('leaflet');
const MARKERCLUSTER = require.resolve('leaflet.markercluster');
type Transform = (code: string, id: string) => { code: string } | null;
const transform = bindLeafletGlobalPlugin().transform as Transform;

// commonjs() wraps each CommonJS file in a function, so its `var L` is local.
const asCommonJs = (code: string) => `(function (module, exports, require) {\n${code}\n})(module, exports, require);`;

type Leaflet = { FeatureGroup: abstract new (...args: never[]) => unknown; MarkerClusterGroup?: unknown; markerClusterGroup?: () => unknown };

const windows: Window[] = [];
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

/** A page where a classic script declared `const L`, then the bundle loaded Leaflet. */
function pageWithConflictingL(): { ctx: vm.Context; leaflet: Leaflet } {
  const win = new Window();
  windows.push(win);
  const ctx = vm.createContext({ window: win, document: win.document, navigator: win.navigator, self: win });
  vm.runInContext('const L = {};', ctx);
  ctx.module = { exports: {} };
  ctx.exports = ctx.module.exports;
  vm.runInContext(readFileSync(LEAFLET, 'utf8'), ctx);
  const leaflet = ctx.module.exports as Leaflet;
  ctx.module = { exports: {} };
  ctx.exports = ctx.module.exports;
  ctx.require = (id: string) => {
    if (id !== 'leaflet') throw new Error(`unexpected require(${id})`);
    return leaflet;
  };
  return { ctx, leaflet };
}

describe('bind-leaflet-global build plugin', () => {
  it('without it, a page-level const L stops markercluster loading', () => {
    const { ctx, leaflet } = pageWithConflictingL();
    expect(ctx.window.L).toBe(leaflet); // Leaflet did set window.L
    expect(() => vm.runInContext(asCommonJs(readFileSync(MARKERCLUSTER, 'utf8')), ctx)).toThrow(/reading 'extend'/);
  });

  it('with it, markercluster extends the bundled Leaflet despite a page-level const L', () => {
    const { ctx, leaflet } = pageWithConflictingL();
    const out = transform(readFileSync(MARKERCLUSTER, 'utf8'), MARKERCLUSTER);
    expect(out).not.toBeNull();
    vm.runInContext(asCommonJs(out!.code), ctx);
    expect(typeof leaflet.MarkerClusterGroup).toBe('function');
    expect(leaflet.markerClusterGroup?.()).toBeInstanceOf(leaflet.FeatureGroup);
    expect(vm.runInContext('L', ctx)).toEqual({}); // the page's own L is left alone
  });

  it('changes only markercluster JavaScript', () => {
    expect(transform('x', LEAFLET)).toBeNull();
    expect(transform('x', require.resolve('leaflet.markercluster/dist/MarkerCluster.css'))).toBeNull();
    expect(transform('x', '/repo/src/weather-radar-card.ts')).toBeNull();
  });

  // The require must be there before commonjs() turns it into the shared module.
  it('runs before commonjs() in both bundles', () => {
    for (const cfg of configs as { plugins: ({ name?: string } | false)[] }[]) {
      const names = cfg.plugins.filter((p): p is { name: string } => !!p && !!p.name).map((p) => p.name);
      expect(names).toContain('bind-leaflet-global');
      expect(names.indexOf('bind-leaflet-global')).toBeLessThan(names.indexOf('commonjs'));
    }
  });
});
