import test from 'node:test';
import assert from 'node:assert/strict';

import { getTime } from '../utils';

test('getTime gives the current time, or a given moment', () => {
  const before = Date.now();
  const now = Date.parse(getTime());

  assert.ok(now >= before && now <= Date.now());
  assert.equal(Date.parse(getTime(1_700_000_000_123)), 1_700_000_000_123);
  assert.match(getTime(1_700_000_000_123), /^2023-11-1\dT.*(Z|[+-]\d\d:\d\d)$/);
});
