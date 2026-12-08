import assert from 'node:assert/strict';

// Use the same package-identity rules before packing, verifying or publishing.
export function npmPackageName(name = 'dsh-follow') {
  assert.match(name, /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/, 'Invalid DSH npm package name');
  assert.ok(name.length <= 214, 'The npm name exceeds the DSH installer limit');
  return name;
}
