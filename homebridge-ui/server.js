import https from 'node:https';
import { isIP } from 'node:net';
import bonjour from 'bonjour';
import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';

const PIN_REGEXP = /^[0-9]{4}-[0-9]{4}-[0-9]{4}$/;
const LOCAL_API_PORT = 8443;
const LOCAL_API_PATH = '/enduser-mobile-web/1/enduserAPI';

/**
 * Look for TaHoma / Connexoon gateways announcing themselves on the local network (mDNS).
 * Gateways publish a `_kizbox._tcp` service, plus `_kizboxdev._tcp` once developer mode
 * (the local API) is activated. The gateway PIN is part of the service name and TXT record.
 */
function discoverGateways(timeoutMs) {
    return new Promise((resolve) => {
        const mdns = bonjour();
        const found = new Map();

        const browser = mdns.find({}, (service) => {
            const type = String(service.type || '').toLowerCase();
            if (!type.startsWith('kizbox')) {
                return;
            }
            const addresses = Array.isArray(service.addresses) ? service.addresses : [];
            const ip = addresses.find((address) => isIP(address) === 4) || addresses.find((address) => isIP(address) === 6);
            const txt = service.txt || {};
            const pinInName = String(service.name || '').match(/[0-9]{4}-[0-9]{4}-[0-9]{4}/);
            // some firmwares publish a malformed TXT record, so the service name is the reliable source
            const pinInTxt = Object.values(txt).map((value) => String(value)).find((value) => PIN_REGEXP.test(value));
            const pin = pinInName ? pinInName[0] : pinInTxt;
            const key = pin || ip || service.name;
            if (!key) {
                return;
            }
            const previous = found.get(key) || {};
            found.set(key, {
                name: previous.name || service.name || 'TaHoma',
                pin: previous.pin || pin,
                ip: previous.ip || ip,
                firmware: previous.firmware || txt.fw_version,
                apiVersion: previous.apiVersion || txt.api_version,
                // the local API is only reachable when the developer mode service is announced
                developerMode: previous.developerMode || type === 'kizboxdev',
            });
        });

        setTimeout(() => {
            browser.stop();
            mdns.destroy();
            resolve([...found.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))));
        }, timeoutMs);
    });
}

function localApiGet(host, token, path) {
    return new Promise((resolve, reject) => {
        const request = https.request({
            host,
            port: LOCAL_API_PORT,
            path: LOCAL_API_PATH + path,
            method: 'GET',
            headers: { Authorization: 'Bearer ' + token },
            // the gateway uses a certificate signed by Somfy's own authority (same as the plugin itself)
            rejectUnauthorized: false,
            timeout: 8000,
        }, (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => body += chunk);
            response.on('end', () => {
                if (response.statusCode === 200) {
                    try {
                        resolve(JSON.parse(body));
                    } catch {
                        reject(new Error('Unexpected answer from the gateway'));
                    }
                } else if (response.statusCode === 401) {
                    reject(new Error('The gateway refused the token (401)'));
                } else {
                    reject(new Error('The gateway answered with HTTP ' + response.statusCode));
                }
            });
        });
        request.on('timeout', () => request.destroy(new Error('The gateway did not answer in time')));
        request.on('error', reject);
        request.end();
    });
}

class UiServer extends HomebridgePluginUiServer {
    constructor() {
        super();
        this.onRequest('/discover', this.discover.bind(this));
        this.onRequest('/test', this.test.bind(this));
        this.ready();
    }

    async discover(payload) {
        const timeoutMs = Math.min(Math.max(Number(payload?.timeoutMs) || 4000, 1000), 15000);
        try {
            return await discoverGateways(timeoutMs);
        } catch (error) {
            throw new RequestError('Gateway discovery failed: ' + error.message, { status: 500 });
        }
    }

    /**
     * Check a local API configuration: `user` is the gateway PIN or IP, `password` the token.
     * The token is only sent to the gateway itself, on the local network.
     */
    async test(payload) {
        const user = String(payload?.user || '').trim();
        const token = String(payload?.password || '').trim();
        if (!user || !token) {
            throw new RequestError('Gateway PIN/IP and token are both required.', { status: 400 });
        }

        let host = user;
        if (PIN_REGEXP.test(user)) {
            const gateways = await discoverGateways(4000);
            const gateway = gateways.find((g) => g.pin === user && g.ip);
            if (!gateway) {
                throw new RequestError('No gateway with PIN ' + user + ' was found on the network.', { status: 404 });
            }
            host = gateway.ip;
        } else if (isIP(user) === 0) {
            throw new RequestError('Expected a gateway PIN (XXXX-XXXX-XXXX) or an IP address.', { status: 400 });
        }

        try {
            const version = await localApiGet(host, token, '/apiVersion');
            const devices = await localApiGet(host, token, '/setup/devices');
            return {
                host,
                protocolVersion: version?.protocolVersion,
                devices: Array.isArray(devices) ? devices.length : 0,
            };
        } catch (error) {
            throw new RequestError(error.message, { status: 502 });
        }
    }
}

(() => new UiServer())();
