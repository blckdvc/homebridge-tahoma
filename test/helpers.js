import { mock } from 'node:test';

export function createLogger() {
    const lines = [];
    const write = (level) => (...args) => lines.push(level + ' ' + args.map(String).join(' '));
    return { lines, info: write('info'), warn: write('warn'), error: write('error'), debug: write('debug') };
}

/**
 * Replace the network by `handler(url)`, which returns response data, or throws:
 * a number to answer with this HTTP status, anything else to simulate a network failure.
 */
export function mockNetwork(client, handler) {
    const calls = [];
    client.api.client.defaults.adapter = async (config) => {
        calls.push(config.url);
        try {
            return { status: 200, headers: {}, config, data: await handler(config.url) };
        } catch (error) {
            if (typeof error === 'number') {
                const response = { status: error, headers: {}, config, data: { error: 'refused' } };
                throw Object.assign(new Error('HTTP ' + error), { isAxiosError: true, response });
            }
            throw error;
        }
    };
    return calls;
}

export async function flush() {
    for (let i = 0; i < 50; i++) {
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/** Advance mocked time second by second, letting promises settle */
export async function advance(seconds) {
    for (let i = 0; i < seconds; i++) {
        mock.timers.tick(1000);
        for (let j = 0; j < 12; j++) {
            await new Promise((resolve) => setImmediate(resolve));
        }
    }
}
