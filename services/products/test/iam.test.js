// The real AWS signer, with fake credentials (signing is local: no AWS call).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { rdsTokenSource } from '../src/iam.js';

describe('rdsTokenSource', () => {
  const saved = {};
  const FAKE = { AWS_ACCESS_KEY_ID: 'test-not-a-real-key-id', AWS_SECRET_ACCESS_KEY: 'test-not-a-real-secret', AWS_SESSION_TOKEN: 'test-session' };
  before(() => {
    for (const [k, v] of Object.entries(FAKE)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  after(() => {
    for (const k of Object.keys(FAKE)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('makes a 15-minute token for this user on this host, fresh on each call', async () => {
    const token = await rdsTokenSource({ host: 'shop.abc123.ap-south-1.rds.amazonaws.com', port: 5432, user: 'products_app', region: 'ap-south-1' });
    const first = await token();
    assert.match(first, /^shop\.abc123\.ap-south-1\.rds\.amazonaws\.com:5432\/\?Action=connect&DBUser=products_app&/);
    assert.match(first, /X-Amz-Expires=900/, '900 s = 15 minutes');
    assert.match(first, /X-Amz-Credential=test-not-a-real-key-id%2F\d{8}%2Fap-south-1%2Frds-db%2Faws4_request/);
    await new Promise((r) => setTimeout(r, 1100));
    assert.notEqual(await token(), first, 'a new signature each time (it includes the time)');
  });
});
