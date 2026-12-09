import { test } from 'node:test';
import assert from 'node:assert/strict';

import { scrubEnv } from '../src/env.ts';

test('drops credential-shaped names and DSH_ variables, keeps the rest', () => {
  const env = scrubEnv({ PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'x', OPENAI_API_KEY: 'y', MY_SECRET: 'z', DSH_PROFILE: 'p', EMPTY: undefined });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h' });
});
