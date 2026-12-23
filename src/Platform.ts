import { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { Client, Execution, Action, Device } from './overkiz-client/index.js';
import Mapper from './Mapper.js';
import SceneMapper from './SceneMapper.js';
import { CustomCharacteristics } from './CustomCharacteristics.js';
import { BLUE, GREY, RESET } from './colors.js';


export let Services: typeof Service;
export let Characteristics: typeof Characteristic;

const DEFAULT_RETRY_DELAY = 60;
const MAX_RETRY_DELAY = 300;

/**
 * Make a device label acceptable as a HomeKit name.
 * HAP-NodeJS 2 (Homebridge 2) warns about names that do not start and end with a letter
 * or number, contain unsupported symbols or exceed 64 characters, and the Home app may
 * refuse such accessories.
 */
export function sanitizeName(name: string): string {
    const sanitized = String(name ?? '')
        .replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu, ' ')
        .replace(/\p{Zs}+/gu, ' ')
        .substring(0, 64)
        .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    return sanitized.length > 0 ? sanitized : 'Device';
}

/**
 * Scenes never set the accessory information, whereas devices always set their manufacturer
 */
function isScene(accessory: PlatformAccessory): boolean {
    return accessory.getService(Services.AccessoryInformation)
        ?.getCharacteristic(Characteristics.Manufacturer).value === 'Default-Manufacturer';
}

/**
 * Less than half of the known accessories were received
 */
function isMostlyEmpty(received: number, known: number): boolean {
    return received * 2 < known;
}

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class Platform implements DynamicPlatformPlugin {
    // this is used to track restored cached accessories
    private readonly accessories: PlatformAccessory[] = [];
    // accessories known before this start, to detect an incomplete answer from the gateway
    private restored: PlatformAccessory[] = [];
    public readonly client: Client;
    public devices: Array<Device> = [];

    private readonly exclude: Array<string>;
    private readonly exposeScenarios: boolean | Array<string>;
    public readonly devicesConfig: Array<unknown> = [];

    private translations;
    private executionPromise;
    private retryDelay = DEFAULT_RETRY_DELAY;

    constructor(public readonly log: Logger, public readonly config: PlatformConfig, public readonly api: API) {
        Services = this.api.hap.Service;
        Characteristics = this.api.hap.Characteristic;
        new CustomCharacteristics(this.api.hap);
        this.log.debug('Finished initializing platform:', this.config.name);

        this.exclude = config.exclude || [];
        this.exclude.push('Pod', 'ConfigurationComponent', 'NetworkComponent', 'ProtocolGateway', 'ConsumptionSensor',
            'OnOffHeatingSystem', 'Wifi', 'RemoteController',
            // AtlanticElectricalTowelDryer bad sensors
            'io:LightIOSystemDeviceSensor', 'io:RelativeHumidityIOSystemDeviceSensor', 'enocean:EnOceanHumidityComfortSensor',
            'WeatherForecastSensor',
        );
        this.exposeScenarios = config.exposeScenarios;
        config.devicesConfig?.forEach(x => this.devicesConfig[x.key] = x);

        const logger = Object.assign({}, log, {
            debug: (...args) => {
                if (config['debug']) {
                    log.info('\x1b[90m', ...args);
                } else {
                    log.debug(args.shift(), ...args);
                }
            },
        });
        this.client = new Client(logger, config);

        // When this event is fired it means Homebridge has restored all cached accessories from disk.
        // Dynamic Platform plugins should only register new accessories after this event was fired,
        // in order to ensure they weren't added to homebridge already. This event can also be used
        // to start discovery of new accessories.
        this.api.on('didFinishLaunching', () => {
            log.debug('Executed didFinishLaunching callback');
            this.restored = [...this.accessories];
            // run the method to discover / register your devices as accessories
            this.discoverDevices();
            if (this.config['service'] !== 'local') {
                this.loadLocation();
            }
        });
    }

    /**
     * This function is invoked when homebridge restores cached accessories from disk at startup.
     * It should be used to setup event handlers for characteristics and update respective values.
     */
    async loadLocation() {
        let countryCode = 'en';
        const location = await this.client.getSetupLocation().catch((error) => this.log.warn('Fail to load lang file:', error));
        if (location?.countryCode) {
            countryCode = location.countryCode.toLowerCase().trim();
        }
        this.translations = await import(`./lang/${countryCode}.json`, { with: { type: 'json' } })
            .catch(() => import('./lang/en.json', { with: { type: 'json' } }))
            .then((c) => c.default);

    }

    /**
     * This function is invoked when homebridge restores cached accessories from disk at startup.
     * It should be used to setup event handlers for characteristics and update respective values.
     */
    async configureAccessory(accessory: PlatformAccessory) {
        if (!this.accessories.map((a) => a.UUID).includes(accessory.UUID)) {
            this.accessories.push(accessory);
        }
    }

    private isExcluded(device: Device): boolean {
        return this.exclude.includes(device.definition.uiClass) ||
            this.exclude.includes(device.definition.widgetName) ||
            this.exclude.includes(device.controllableName) ||
            this.exclude.includes(device.label) ||
            this.exclude.includes(device.protocol);
    }

    /**
     * This is an example method showing how to register discovered accessories.
     * Accessories must only be registered once, previously created accessories
     * must not be registered again to prevent "duplicate UUID" errors.
     */
    async discoverDevices() {
        try {
            const uuids = Array<string>();
            const excluded = Array<string>();
            let scenesCount = 0;
            const devices = await this.client.getDevices();
            this.devices = devices;
            this.log.debug(devices.length + ' devices discovered');

            const supportedDevices = devices.filter((device) => {
                if (this.isExcluded(device)) {
                    excluded.push(device.uuid);
                    return false;
                }
                return true;
            });

            // Accessories excluded in the configuration are expected to disappear, the others are not
            const expectedDevices = this.restored.filter((accessory) => !isScene(accessory) && !excluded.includes(accessory.UUID));
            if (supportedDevices.length === 0 && expectedDevices.length > 0) {
                // Most likely a gateway still starting or a service outage: keep everything and retry later
                throw new Error('No device received, ' + expectedDevices.length + ' known accessories are kept');
            }

            // loop over the discovered devices and register each one if it has not already been registered
            for (const device of supportedDevices) {
                // see if an accessory with the same uuid has already been registered and restored from
                // the cached devices we stored in the `configureAccessory` method above
                let accessory = this.accessories.find(accessory => accessory.UUID === device.uuid);

                if (accessory) {
                    // the accessory already exists
                    // Fix names cached by previous versions that HomeKit (HAP-NodeJS 2) rejects
                    const validName = sanitizeName(accessory.displayName);
                    if (accessory.displayName !== validName) {
                        accessory.displayName = validName;
                        accessory.getService(Services.AccessoryInformation)?.updateCharacteristic(Characteristics.Name, validName);
                        this.api.updatePlatformAccessories([accessory]);
                    }
                    //this.log.info('Updating accessory:', accessory.displayName);
                    /*
                    const newaccessory = new this.api.platformAccessory(sanitizeName(device.label), device.uuid);
                    newaccessory.context.device = device;
                    await this.configureAccessory(newaccessory);
                    const services = newaccessory.services.map((service) => service.UUID);
                    accessory.services
                        .filter((service) => !services.includes(service.UUID))
                        .forEach((services) => accessory?.removeService(services));
                    this.api.updatePlatformAccessories([accessory]);
                    */
                } else {
                    // the accessory does not yet exist, so we need to create it
                    this.log.info('Create accessory:', device.label);
                    accessory = new this.api.platformAccessory(sanitizeName(device.label), device.uuid);
                    //accessory.context.device = device;
                    await this.configureAccessory(accessory);
                    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
                }

                this.log.info(`Configure device ${BLUE}${accessory.displayName}${RESET}`);
                this.log.info(`${GREY}  ${device.definition.uiClass} > ${device.definition.widgetName}`);

                // eslint-disable-next-line max-len
                const mapper = await import(`./mappers/${device.definition.uiClass}/${device.definition.widgetName}/${device.uniqueName}.js`)
                    .catch(() => import(`./mappers/${device.definition.uiClass}/${device.definition.widgetName}.js`))
                    .catch(() => import(`./mappers/${device.definition.uiClass}.js`))
                    .then((c) => c.default)
                    .catch(() => Mapper);
                new mapper(this, accessory, device).build();

                uuids.push(device.uuid);
            }


            if (this.exposeScenarios) {
                const actionGroups = await this.client.getActionGroups();

                for (const actionGroup of actionGroups) {
                    if (this.exclude.includes(actionGroup.label) || actionGroup.label.startsWith('internal:') || actionGroup.label === '') {
                        excluded.push(actionGroup.oid);
                        continue;
                    }

                    let accessory = this.accessories.find(accessory => accessory.UUID === actionGroup.oid);

                    if (!accessory) {
                        // the accessory does not yet exist, so we need to create it
                        this.log.info('Create accessory', actionGroup.label);
                        accessory = new this.api.platformAccessory(sanitizeName(actionGroup.label), actionGroup.oid);
                        await this.configureAccessory(accessory);
                        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
                    }

                    this.log.info('Map scene', accessory.displayName);

                    new SceneMapper(this, accessory, actionGroup);
                    uuids.push(actionGroup.oid);
                    scenesCount++;
                }
            }

            const deleted = this.accessories.filter((accessory) => !uuids.includes(accessory.UUID));
            const expectedScenes = this.exposeScenarios
                ? this.restored.filter((accessory) => isScene(accessory) && !excluded.includes(accessory.UUID))
                : [];
            if (
                isMostlyEmpty(supportedDevices.length, expectedDevices.length) ||
                isMostlyEmpty(scenesCount, expectedScenes.length)
            ) {
                this.log.warn(`Received ${supportedDevices.length} devices and ${scenesCount} scenes, but ` +
                    `${expectedDevices.length} devices and ${expectedScenes.length} scenes were known. ` +
                    'The list looks incomplete: no accessory is removed.');
                deleted.forEach((accessory) => this.log.warn('  Kept:', accessory.displayName));
                this.log.warn('Restart Homebridge once the gateway is fully available. If these accessories no longer exist, ' +
                    'remove them from the Homebridge UI (cached accessories).');
            } else if (deleted.length > 0) {
                deleted.forEach((accessory) => this.log.info('Remove accessory:', accessory.displayName));
                this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, deleted);
            }
            this.retryDelay = DEFAULT_RETRY_DELAY;
        } catch (error: any) {
            this.log.error(error);
            this.log.error('Retry in ' + this.retryDelay + ' sec...');
            setTimeout(this.discoverDevices.bind(this), this.retryDelay * 1000);
            this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY);
        }
    }

    /*
        action: The action to execute
    */
    public executeAction(label: string, action: Action, highPriority = false, standalone = false) {
        if (standalone) {
            // Run action in standalone execution
            return this.client.execute(highPriority ? 'apply/highPriority' : 'apply', new Execution(label + ' - HomeKit', action));
        } else {
            if (this.executionPromise) {
                this.executionPromise.execution.addAction(action);
                this.executionPromise.execution.label = 'Execute scene (' +
                    this.executionPromise.execution.actions.length + ' devices) - HomeKit';
            } else {
                this.executionPromise = new Promise((resolve, reject) => {
                    setTimeout(() => {
                        this.client.execute(highPriority ? 'apply/highPriority' : 'apply', this.executionPromise.execution)
                            .then(resolve)
                            .catch(reject);
                        this.executionPromise = null;
                    }, 100);
                });
                this.executionPromise.execution = new Execution(label + ' - HomeKit', action);
            }
            return this.executionPromise;
        }
    }

    /**
     * Translate
     * @param path 
     * @returns string
     */
    public translate(label: string): string | null {
        const path = label.split('.');
        let translation = this.translations;
        for (const key of path) {
            if (typeof translation === 'object' && key in translation) {
                translation = translation[key];
            } else if (typeof translation === 'string') {
                if (translation.includes(':param')) {
                    translation = translation.replace(':param', key);
                }
                return translation;
            }
        }
        return label;
    }
}
