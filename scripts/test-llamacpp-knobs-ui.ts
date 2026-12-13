/**
 * OFFLINE checks for the client llama.cpp knob module (src/utils/llamacppKnobs.ts):
 *
 * 1. the launch preview reports the vision projector honestly (paired / off /
 *    none found) and `--no-mmproj-offload` only when it would be emitted;
 * 2. recommended profiles match the right model keys, and every profile value
 *    passes the SERVER's strict schemas (so "Aplicar perfil" can never 400);
 * 3. profileApplied detects a saved profile and a later divergence.
 */
import assert from 'node:assert/strict';
import {
  LLAMACPP_KNOB_DEFAULTS,
  LLAMACPP_RECOMMENDED_PROFILES,
  deriveLaunchRows,
  profileApplied,
  recommendedProfileFor,
} from '../src/utils/llamacppKnobs.js';
import { KNOB_OVERRIDE_SCHEMA, LLAMACPP_SAMPLING_OVERRIDE_SCHEMA } from '../server/providers/llamacpp.js';

let checks = 0;
function ok(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok ${checks} - ${name}`);
}

const rowsFor = (overrides: Record<string, unknown>, mmprojPath: string | null) =>
  Object.fromEntries(
    deriveLaunchRows({
      defaults: { ...LLAMACPP_KNOB_DEFAULTS },
      overrides,
      modelKey: 'Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002',
      mmprojPath,
    }).map((row) => [row.key, row]),
  );

ok('preview: a paired projector stays off until vision is turned on', () => {
  const rows = rowsFor({}, 'C:\\m\\mmproj-BF16.gguf');
  assert.equal(rows.vision.value, 'off (projector found)');
  assert.equal(rows.vision.flag, null);
  assert.equal(rows.mmproj_offload.flag, null);
});

ok('preview: vision on shows --mmproj; GPU placement is the server default', () => {
  const rows = rowsFor({ vision: true }, 'C:\\m\\mmproj-BF16.gguf');
  assert.equal(rows.vision.value, 'on');
  assert.equal(rows.vision.flag, '--mmproj');
  assert.equal(rows.mmproj_offload.flag, null);
  assert.equal(rows.mmproj_offload.value, 'true (server default)');
  assert.equal(rows.cache_ram.flag, null, 'unset cache_ram is omitted');
});

ok('preview: CPU placement and cache_ram surface their flags', () => {
  const rows = rowsFor({ vision: true, mmproj_offload: false, cache_ram: 1024 }, 'C:\\m\\mmproj-BF16.gguf');
  assert.equal(rows.mmproj_offload.flag, '--no-mmproj-offload');
  assert.equal(rows.cache_ram.flag, '--cache-ram');
  assert.equal(rows.cache_ram.value, '1024');
});

ok('preview: vision off, or no projector found, emits no projector flags', () => {
  const off = rowsFor({ vision: false, mmproj_offload: false }, 'C:\\m\\mmproj-BF16.gguf');
  assert.equal(off.vision.value, 'off');
  assert.equal(off.vision.flag, null);
  assert.equal(off.mmproj_offload.flag, null);
  const none = rowsFor({}, null);
  assert.equal(none.vision.value, 'no projector found');
  assert.equal(none.vision.flag, null);
});

ok('recommendedProfileFor matches Qwen4-35B-A3B keys only', () => {
  assert.equal(recommendedProfileFor('Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002')?.id, 'qwen4-35b-a3b');
  assert.equal(recommendedProfileFor('qwen4-35b-a3b-Q8_0')?.id, 'qwen4-35b-a3b');
  assert.equal(recommendedProfileFor('Qwen3.6-35B-A3B-Q4_K_M'), null);
  assert.equal(recommendedProfileFor(''), null);
  assert.equal(recommendedProfileFor(null), null);
});

ok('every recommended profile passes the server knob + sampling schemas', () => {
  for (const profile of LLAMACPP_RECOMMENDED_PROFILES) {
    const knobs = KNOB_OVERRIDE_SCHEMA.safeParse(profile.knobs);
    assert.ok(knobs.success, `${profile.id} knobs: ${knobs.success ? '' : knobs.error.issues[0]?.message}`);
    const sampling = LLAMACPP_SAMPLING_OVERRIDE_SCHEMA.safeParse(profile.sampling);
    assert.ok(sampling.success, `${profile.id} sampling rejected`);
  }
});

ok('Qwen4 profile pins the measured launch facts', () => {
  const profile = recommendedProfileFor('Qwen4-35B-A3B-x')!;
  assert.equal(profile.knobs.ctx, 131072);
  assert.equal(profile.knobs.mtp, 0, 'MTP did not speed it up on this machine');
  assert.equal(profile.knobs.reasoning_budget, -1, 'no thinking cap; effort levels dose it');
  assert.equal(profile.knobs.vision, false, 'chat sends no images; the projector would only cost RAM');
  assert.equal(profile.knobs.mmproj_offload, false, 'if re-enabled, keep VRAM for context');
  assert.equal(profile.sampling.temp, 1.0);
});

ok('profileApplied: true once saved, false after any profile value diverges', () => {
  const profile = recommendedProfileFor('Qwen4-35B-A3B-x')!;
  assert.equal(profileApplied(profile, undefined, undefined), false);
  assert.equal(profileApplied(profile, { ...profile.knobs, threads: 12 }, { ...profile.sampling, presence_penalty: 0 }), true,
    'extra keys do not matter');
  assert.equal(profileApplied(profile, { ...profile.knobs, ctx: 8192 }, profile.sampling), false);
  assert.equal(profileApplied(profile, profile.knobs, { ...profile.sampling, temp: 0.6 }), false);
});

console.log(`llamacpp knobs UI tests passed (${checks} checks)`);
