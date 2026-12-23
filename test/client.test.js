import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Client } from '../dist/overkiz-client/index.js';
import { advance, createLogger, flush, mockNetwork } from './helpers.js';

const CONFIG = { service: 'local', user: '192.0.2.1', password: 'token', pollingPeriod: 60 };

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }));
afterEach(() => mock.timers.reset());

test('logs in again after a failed first login', async () => {
    const client = new Client(createLogger(), CONFIG);
    let online = false;
    mockNetwork(client, (url) => {
        if (!online) {
            throw new Error('connect EHOSTUNREACH');
        }
        return url === '/events/register' ? { id: 'listener' } : [];
    });

    await assert.rejects(client.getDevices(), /EHOSTUNREACH/);
    online = true;
    assert.deepEqual(await client.getDevices(), []);
});

test('concurrent requests share a single login', async () => {
    const client = new Client(createLogger(), CONFIG);
    const calls = mockNetwork(client, (url) => url === '/events/register' ? { id: 'listener' } : []);
    await Promise.all([client.getDevices(), client.getDevices()]);
    assert.equal(calls.filter((url) => url === '/apiVersion').length, 1);
});

test('registers for events again after a long outage following a rejected session', async () => {
    const client = new Client(createLogger(), CONFIG);
    let outage = false;
    let listeners = 0;
    const calls = mockNetwork(client, (url) => {
        if (outage) {
            throw url.endsWith('/fetch') ? 401 : new Error('connect ECONNREFUSED');
        }
        return url === '/events/register' ? { id: 'listener' + (++listeners) } : [];
    });
    await client.getDevices();
    await flush();
    assert.equal(listeners, 1);

    outage = true;
    await advance(3600);
    outage = false;
    calls.length = 0;
    // The delay between two attempts never exceeds 5 minutes, plus one polling period
    await advance(6 * 60 + 60);
    assert.equal(listeners, 2);
    assert.ok(calls.includes('/events/listener2/fetch'));
});

test('registers for events again when a command hits the rejected session first', async () => {
    const client = new Client(createLogger(), CONFIG);
    let rejected = false;
    let outage = false;
    let listeners = 0;
    mockNetwork(client, (url) => {
        if (outage) {
            throw rejected && url !== '/apiVersion' ? 401 : new Error('connect ECONNREFUSED');
        }
        return url === '/events/register' ? { id: 'listener' + (++listeners) } : [];
    });
    await client.getDevices();
    await flush();
    outage = rejected = true;
    await assert.rejects(client.refreshDeviceStates('io://1/2'));
    outage = false;
    await advance(120);
    assert.equal(listeners, 2);
});
