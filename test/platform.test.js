import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { PlatformAccessory } from '../node_modules/homebridge/dist/platformAccessory.js';
import { Platform } from '../dist/Platform.js';
import { advance, createLogger, flush, mockNetwork } from './helpers.js';

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }));
afterEach(() => mock.timers.reset());

const shutter = (i) => ({
    deviceURL: 'io://1234-5678-9012/' + i,
    label: 'Shutter ' + i,
    controllableName: 'io:RollerShutterGenericIOComponent',
    definition: {
        uiClass: 'RollerShutter', widgetName: 'PositionableRollerShutter', type: 'ACTUATOR',
        commands: [{ commandName: 'setClosure', nparams: 1 }],
    },
    states: [{ name: 'core:ClosureState', type: 1, value: 0 }],
});
const gateway = {
    deviceURL: 'internal://1234-5678-9012/pod/0',
    label: 'Box',
    controllableName: 'internal:PodV2Component',
    definition: { uiClass: 'Pod', widgetName: 'Pod', type: 'ACTUATOR', commands: [] },
    states: [],
};
const shutters = (count) => Array.from({ length: count }, (_, i) => shutter(i + 1));
const scenes = (count) => Array.from({ length: count }, (_, i) => ({
    oid: `00000000-0000-4000-8000-00000000000${i + 1}`, label: 'Scene ' + (i + 1), actions: [],
}));

/** Start the platform with accessories cached by a previous run */
async function start(setup, cached = [], config = {}) {
    const api = new HomebridgeAPI();
    const removed = [];
    const registered = [];
    api.registerPlatformAccessories = (plugin, platform, accessories) => {
        for (const accessory of accessories) {
            accessory._associatedPlugin = plugin;
            accessory._associatedPlatform = platform;
            registered.push(accessory);
        }
    };
    api.unregisterPlatformAccessories = (plugin, platform, accessories) => removed.push(...accessories.map((a) => a.displayName));
    api.updatePlatformAccessories = () => null;
    const log = createLogger();
    const platform = new Platform(log, {
        platform: 'Tahoma', service: 'local', user: '192.0.2.1', password: 'token', ...config,
    }, api);
    mockNetwork(platform.client, (url) => {
        switch (url) {
            case '/setup/devices': return structuredClone(setup.devices);
            case '/actionGroups': return structuredClone(setup.scenes ?? []);
            case '/events/register': return { id: 'listener' };
            default: return setup.request?.(url) ?? [];
        }
    });
    for (const accessory of cached) {
        // Same round trip through the disk cache as in Homebridge
        await platform.configureAccessory(PlatformAccessory.deserialize(JSON.parse(JSON.stringify(PlatformAccessory.serialize(accessory)))));
    }
    api.emit('didFinishLaunching');
    for (let i = 0; i < 10; i++) {
        await flush();
    }
    return { platform, log, removed, registered };
}

test('removes a device that is really gone', async () => {
    const { registered } = await start({ devices: shutters(10) });
    assert.equal(registered.length, 10);
    const { removed } = await start({ devices: shutters(9) }, registered);
    assert.deepEqual(removed, ['Shutter 10']);
});

for (const [name, devices] of [['empty', []], ['limited to the gateway', [gateway]]]) {
    test(`keeps accessories and retries when the list is ${name}`, async () => {
        const { registered } = await start({ devices: shutters(10) });
        const setup = { devices };
        const { platform, removed, log } = await start(setup, registered);
        assert.deepEqual(removed, []);
        assert.ok(log.lines.some((line) => line.includes('Retry in')));

        setup.devices = shutters(10);
        await advance(61);
        await flush();
        assert.equal(platform.devices.length, 10);
        assert.deepEqual(removed, []);
    });
}

test('keeps accessories when the list is mostly empty', async () => {
    const { registered } = await start({ devices: shutters(10) });
    const { removed, log } = await start({ devices: shutters(4) }, registered);
    assert.deepEqual(removed, []);
    assert.ok(log.lines.some((line) => line.includes('looks incomplete')));
});

test('removes devices excluded in the configuration, even most of them', async () => {
    const { registered } = await start({ devices: shutters(3) });
    const { removed } = await start({ devices: shutters(3) }, registered, { exclude: ['RollerShutter'] });
    assert.equal(removed.length, 3);
});

test('scenes are checked separately from devices', async () => {
    const all = { devices: shutters(2), scenes: scenes(6) };
    const { registered } = await start(all, [], { exposeScenarios: true });
    assert.equal(registered.length, 8);

    const noScenes = await start({ devices: shutters(2) }, registered, { exposeScenarios: true });
    assert.deepEqual(noScenes.removed, []);

    const noDevices = await start({ devices: [], scenes: scenes(6) }, registered, { exposeScenarios: true });
    assert.deepEqual(noDevices.removed, []);

    const disabled = await start(all, registered, { exposeScenarios: false });
    assert.equal(disabled.removed.length, 6);
});

test('does not install process-wide error handlers', async () => {
    const count = () => process.listenerCount('unhandledRejection') + process.listenerCount('uncaughtException');
    const before = count();
    await start({ devices: [] });
    assert.equal(count(), before);
});

test('a command failing from a state update is logged and does not reject', async () => {
    const rejections = [];
    const onRejection = (error) => rejections.push(error);
    process.on('unhandledRejection', onRejection);
    try {
        const setup = { devices: shutters(1), request: (url) => url === '/exec/apply' ? { execId: 'exec' } : [] };
        const { platform, log, registered } = await start(setup, [], {
            devicesConfig: [{ key: 'Shutter 1', blindsOnRollerShutter: true }],
        });
        const service = registered[0].getService(platform.api.hap.Service.WindowCovering);
        service.getCharacteristic(platform.api.hap.Characteristic.TargetPosition).setValue(0);
        await advance(2);
        setup.request = () => {
            throw new Error('connect ECONNREFUSED');
        };
        platform.client.executionPool['exec'].onStateUpdate('COMPLETED', {});
        await advance(2);
        assert.ok(log.lines.some((line) => line.includes('Unable to adjust blinds position')), log.lines.join('\n'));
        assert.deepEqual(rejections, []);
    } finally {
        process.off('unhandledRejection', onRejection);
    }
});
