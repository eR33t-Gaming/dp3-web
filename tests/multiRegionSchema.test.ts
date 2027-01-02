import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SECRET_RE =
  /(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|xai-[A-Za-z0-9]{20,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)/;

type JsonSchema = Record<string, unknown>;

function resolveRef(root: JsonSchema, ref: string): JsonSchema {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref: ${ref}`);
  let cur: unknown = root;
  for (const seg of ref.slice(2).split('/')) {
    if (!cur || typeof cur !== 'object') throw new Error(`Invalid $ref path: ${ref}`);
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur as JsonSchema;
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return typeof value === expected;
}

/**
 * Dependency-free Draft 2020-12 JSON Schema validator supporting the exact subset
 * used in `deploy/regions.schema.json` ($ref, type, const, enum, pattern, numeric/string/array
 * bounds, required, additionalProperties, properties, items, allOf, if/then).
 */
function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  root: JsonSchema = schema,
  pointer = '$',
): string[] {
  const errors: string[] = [];
  const active = typeof schema.$ref === 'string' ? resolveRef(root, schema.$ref) : schema;

  if (active.type !== undefined) {
    const allowed = Array.isArray(active.type) ? (active.type as string[]) : [active.type as string];
    if (!allowed.some((t) => matchesType(value, t))) {
      errors.push(`${pointer}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : typeof value}`);
      return errors;
    }
  }

  if ('const' in active && JSON.stringify(value) !== JSON.stringify(active.const)) {
    errors.push(`${pointer}: expected const ${JSON.stringify(active.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(active.enum) && !active.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${pointer}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(active.enum)}`);
  }

  if (typeof value === 'string') {
    if (typeof active.minLength === 'number' && value.length < active.minLength) {
      errors.push(`${pointer}: string shorter than minLength ${active.minLength}`);
    }
    if (typeof active.maxLength === 'number' && value.length > active.maxLength) {
      errors.push(`${pointer}: string longer than maxLength ${active.maxLength}`);
    }
    if (typeof active.pattern === 'string' && !new RegExp(active.pattern).test(value)) {
      errors.push(`${pointer}: "${value}" does not match pattern ${active.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof active.minimum === 'number' && value < active.minimum) {
      errors.push(`${pointer}: ${value} < minimum ${active.minimum}`);
    }
    if (typeof active.maximum === 'number' && value > active.maximum) {
      errors.push(`${pointer}: ${value} > maximum ${active.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof active.minItems === 'number' && value.length < active.minItems) {
      errors.push(`${pointer}: array length ${value.length} < minItems ${active.minItems}`);
    }
    if (typeof active.maxItems === 'number' && value.length > active.maxItems) {
      errors.push(`${pointer}: array length ${value.length} > maxItems ${active.maxItems}`);
    }
    if (active.items && typeof active.items === 'object') {
      value.forEach((item, idx) => {
        errors.push(...validateAgainstSchema(item, active.items as JsonSchema, root, `${pointer}[${idx}]`));
      });
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (active.properties ?? {}) as Record<string, JsonSchema>;

    if (Array.isArray(active.required)) {
      for (const key of active.required as string[]) {
        if (!(key in obj)) errors.push(`${pointer}: missing required property "${key}"`);
      }
    }

    if (active.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${pointer}: unexpected additional property "${key}"`);
      }
    }

    for (const [key, propSchema] of Object.entries(props)) {
      if (key in obj) {
        errors.push(...validateAgainstSchema(obj[key], propSchema, root, `${pointer}.${key}`));
      }
    }
  }

  if (Array.isArray(active.allOf)) {
    for (const sub of active.allOf as JsonSchema[]) {
      if (sub.if && sub.then) {
        const condErrors = validateAgainstSchema(value, sub.if as JsonSchema, root, pointer);
        if (condErrors.length === 0) {
          errors.push(...validateAgainstSchema(value, sub.then as JsonSchema, root, pointer));
        }
      } else {
        errors.push(...validateAgainstSchema(value, sub, root, pointer));
      }
    }
  }

  return errors;
}

function loadCanonicalManifest(): Record<string, unknown> {
  const md = fs.readFileSync(path.join(ROOT, 'deploy', 'MULTI-REGION-DEPLOYMENT.md'), 'utf8');
  const jsonBlocks = [...md.matchAll(/```json\s*([\s\S]*?)\s*```/g)];
  const manifestBlock = jsonBlocks
    .map((m) => m[1])
    .find((raw) => raw.includes('"controlPlaneOrigin"') && raw.includes('"tx-central"'));
  expect(manifestBlock, 'Canonical regions.json block missing from MULTI-REGION-DEPLOYMENT.md').toBeDefined();
  return JSON.parse(manifestBlock!) as Record<string, unknown>;
}

describe('Multi-Region NA Schema, Security Boundaries & Spec Integrity', () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'deploy', 'regions.schema.json'), 'utf8'),
  ) as JsonSchema;

  it('validates the canonical 4-region NA topology (Ohio, Texas, Wisconsin, Virginia) cleanly', () => {
    const manifest = loadCanonicalManifest();
    const errors = validateAgainstSchema(manifest, schema);
    expect(errors).toEqual([]);

    const regions = manifest.regions as Array<{
      id: string;
      role: string;
      status: string;
      security: { allowAlexAiSecrets: boolean; allowIdentityRegistry: boolean; tlsMode: string };
    }>;
    const ids = regions.map((r) => r.id);
    expect(ids).toEqual(['ohio', 'tx-central', 'wi-midwest', 'va-east']);

    const primaries = regions.filter((r) => r.role === 'primary');
    expect(primaries).toHaveLength(1);
    expect(primaries[0].id).toBe('ohio');
    expect(primaries[0].security.allowIdentityRegistry).toBe(true);

    for (const node of regions) {
      expect(node.security.allowAlexAiSecrets).toBe(false);
      expect(node.security.tlsMode).toBe('per-host-cert');
      if (node.role === 'regional') {
        expect(node.security.allowIdentityRegistry).toBe(false);
      }
    }
  });

  it('rejects security violations (AlexAI secrets, regional identity registry, wildcard TLS, non-HTTPS, RFC 6265bis __Host-dp3 Domain)', () => {
    const base = loadCanonicalManifest();
    const clone = () => structuredClone(base) as {
      identity: Record<string, unknown>;
      regions: Array<{
        id: string;
        role: string;
        endpoints: Record<string, string>;
        capacity: Record<string, number>;
        security: Record<string, unknown>;
      }>;
    };

    // 1. AlexAI secrets forbidden on ALL game nodes
    const leakedSecret = clone();
    leakedSecret.regions[1].security.allowAlexAiSecrets = true;
    expect(validateAgainstSchema(leakedSecret, schema).join('\n')).toMatch(/allowAlexAiSecrets/);

    // 2. Identity registry forbidden on third-party regional VMs
    const regionalRegistry = clone();
    regionalRegistry.regions[1].security.allowIdentityRegistry = true;
    expect(validateAgainstSchema(regionalRegistry, schema).join('\n')).toMatch(/allowIdentityRegistry/);

    // 3. Wildcard TLS key distribution forbidden
    const wildcardTls = clone();
    wildcardTls.regions[1].security.tlsMode = 'wildcard';
    expect(validateAgainstSchema(wildcardTls, schema).join('\n')).toMatch(/tlsMode/);

    // 4. Unencrypted ws:// or http:// rejected
    const plainWs = clone();
    plainWs.regions[1].endpoints.ws = 'ws://tx.play.er33t.com/ws';
    expect(validateAgainstSchema(plainWs, schema).join('\n')).toMatch(/endpoints\.ws/);

    // 5. RFC 6265bis violation: __Host-dp3 MUST NOT be paired with Domain=.play.er33t.com or parent-cookie
    const hostWithDomain = clone();
    hostWithDomain.identity.cookieDomain = '.play.er33t.com';
    expect(validateAgainstSchema(hostWithDomain, schema).join('\n')).toMatch(/cookieDomain/);

    const hostParentMode = clone();
    hostParentMode.identity.mode = 'parent-cookie';
    expect(validateAgainstSchema(hostParentMode, schema).join('\n')).toMatch(/cookieName|mode/);

    // 6. Excessive ticket TTL (> 120s) rejected
    const longTtl = clone();
    longTtl.identity.ticketTtlSec = 600;
    expect(validateAgainstSchema(longTtl, schema).join('\n')).toMatch(/ticketTtlSec/);

    // 7. Non-64Hz tickRate rejected
    const wrongTick = clone();
    wrongTick.regions[1].capacity.targetTickRate = 30;
    expect(validateAgainstSchema(wrongTick, schema).join('\n')).toMatch(/targetTickRate/);
  });

  it('grounds MULTI-REGION-DEPLOYMENT.md accurately in real playerIdentity.ts, Apache conf, and zero secrets', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'deploy', 'MULTI-REGION-DEPLOYMENT.md'), 'utf8');
    const identitySrc = fs.readFileSync(path.join(ROOT, 'apps', 'server', 'src', 'playerIdentity.ts'), 'utf8');

    expect(identitySrc).toContain("SESSION_COOKIE = '__Host-dp3'");
    expect(doc).toContain('__Host-dp3');
    expect(doc).toContain('__Secure-dp3');
    expect(doc).toContain('RFC 6265bis');
    expect(doc).toContain('tx.play.er33t.com');
    expect(doc).toContain('wi.play.er33t.com');
    expect(doc).toContain('va.play.er33t.com');
    expect(doc).toContain('/api/ping');
    expect(doc).toContain('/api/rooms');
    expect(doc).toContain('alexai.sock');
    expect(doc).toContain('bake-char-atlas.mjs');
    expect(doc).toContain('bake-pbr-cache.mjs');
    expect(doc).not.toMatch(SECRET_RE);
  });

  it('grounds docs/BLITZ-OPEN-GRIT-PASS.md accurately in real blitzOpen/* source files and pointer-safe QA', () => {
    const spec = fs.readFileSync(path.join(ROOT, 'docs', 'BLITZ-OPEN-GRIT-PASS.md'), 'utf8');
    const screenSrc = fs.readFileSync(path.join(ROOT, 'apps', 'client', 'src', 'render', 'blitzOpen', 'screen.ts'), 'utf8');
    const turfSrc = fs.readFileSync(path.join(ROOT, 'apps', 'client', 'src', 'render', 'blitzOpen', 'turf.ts'), 'utf8');
    const coverSrc = fs.readFileSync(path.join(ROOT, 'apps', 'client', 'src', 'render', 'blitzOpen', 'cover.ts'), 'utf8');
    const terracesSrc = fs.readFileSync(path.join(ROOT, 'apps', 'client', 'src', 'render', 'blitzOpen', 'terraces.ts'), 'utf8');

    expect(turfSrc).toContain('function baseTurf');
    expect(turfSrc).toContain('function footprints');
    expect(coverSrc).toContain('export function padding');
    expect(coverSrc).toContain('export function roadCase');
    expect(coverSrc).toContain('export function clearShield');
    expect(coverSrc).toContain('export function frameCoating');
    expect(screenSrc).toContain('export function createEventScreen');
    expect(terracesSrc).toContain('Blitz • event screen');

    expect(spec).toContain('wearLanes');
    expect(spec).toContain('Blitz • event screen');
    expect(spec).toContain('pointer-safe.mjs');
    expect(spec).toContain('assertSafe(page)');
    expect(spec).toContain('feat/blitz-brand');
    expect(spec).not.toMatch(SECRET_RE);
  });
});
