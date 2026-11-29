import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('uses defaults when nothing is set', () => {
    assert.deepEqual({ ...loadConfig({}) }, { port: 8080, logLevel: 'info', shutdownDrainSeconds: 3 });
  });

  it('treats empty variables as not set', () => {
    const cfg = loadConfig({ PORT: '', LOG_LEVEL: '', SHUTDOWN_DRAIN_SECONDS: '' });
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.logLevel, 'info');
    assert.equal(cfg.shutdownDrainSeconds, 3);
  });

  it('reads valid values', () => {
    const cfg = loadConfig({ PORT: '9090', LOG_LEVEL: 'DEBUG', SHUTDOWN_DRAIN_SECONDS: '0' });
    assert.equal(cfg.port, 9090);
    assert.equal(cfg.logLevel, 'debug');
    assert.equal(cfg.shutdownDrainSeconds, 0);
  });

  it('is read-only', () => {
    assert.throws(() => {
      loadConfig({}).port = 1;
    }, TypeError);
  });

  const invalid = [
    ['PORT', '0', /PORT must be 1-65535, got "0"/],
    ['PORT', '65536', /PORT must be 1-65535/],
    ['PORT', 'abc', /PORT must be 1-65535, got "abc"/],
    ['PORT', '80.5', /PORT must be 1-65535/],
    ['PORT', '1e3', /PORT must be 1-65535/],
    ['PORT', ' 80', /PORT must be 1-65535/],
    ['LOG_LEVEL', 'verbose', /LOG_LEVEL must be debug, info, warn or error, got "verbose"/],
    ['SHUTDOWN_DRAIN_SECONDS', '-1', /SHUTDOWN_DRAIN_SECONDS must be 0-60/],
    ['SHUTDOWN_DRAIN_SECONDS', '61', /SHUTDOWN_DRAIN_SECONDS must be 0-60, got "61"/],
  ];
  for (const [name, value, message] of invalid) {
    it(`fails fast on ${name}=${JSON.stringify(value)}`, () => {
      assert.throws(() => loadConfig({ [name]: value }), (err) => err instanceof ConfigError && message.test(err.message));
    });
  }
});
