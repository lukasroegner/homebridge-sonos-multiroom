
const { Listener, DeviceDiscovery } = require('sonos');

const SonosZone = require('./sonos-zone');
const SonosApi = require('./sonos-api');

/**
 * Initializes a new platform instance for the Sonos multiroom plugin.
 * @param log The logging function.
 * @param config The configuration that is passed to the plugin (from the config.json file).
 * @param api The API instance of homebridge (may be null on older homebridge versions).
 */
function SonosMultiroomPlatform(log, config, api) {
    const platform = this;

    // Saves objects for functions
    platform.Accessory = api.platformAccessory;
    platform.Categories = api.hap.Accessory.Categories;
    platform.Service = api.hap.Service;
    platform.Characteristic = api.hap.Characteristic;
    platform.UUIDGen = api.hap.uuid;
    platform.hap = api.hap;
    platform.pluginName = 'homebridge-sonos-multiroom';
    platform.platformName = 'SonosMultiroomPlatform';

    // Checks whether a configuration is provided, otherwise the plugin should not be initialized
    if (!config) {
        return;
    }

    // Defines the variables that are used throughout the platform
    platform.log = log;
    platform.config = config;
    platform.accessories = [];
    platform.devices = [];
    platform.zones = [];

    // Initializes the configuration
    platform.config.zones = platform.config.zones || [];
    platform.config.discoveryTimeout = platform.config.discoveryTimeout || 5000;
    const interval = platform.config.rediscoveryInterval;
    if (interval !== 0 && (!Number.isInteger(interval) || interval < 10000 || interval > 3600000)) {
        platform.config.rediscoveryInterval = 60000;
    }
    platform.config.isApiEnabled = platform.config.isApiEnabled || false;
    platform.config.apiPort = platform.config.apiPort || 40809;
    platform.config.apiToken = platform.config.apiToken || null;

    // Checks whether the API object is available
    if (!api) {
        platform.log('Homebridge API not available, please update your homebridge version!');
        return;
    }

    // Saves the API object to register new devices later on
    platform.log('Homebridge API available.');
    platform.api = api;

    // Subscribes to the event that is raised when homebridge finished loading cached accessories
    platform.api.on('didFinishLaunching', function () {
        platform.log('Cached accessories loaded.');

        // Registers the shutdown event
        platform.api.on('shutdown', function () {
            platform.isShuttingDown = true;
            clearTimeout(platform.rediscoveryTimeout);
            if (platform.discovery) {
                platform.discovery.destroy();
            }
            Listener.stopListener().then(function() {}, function() {});
        });
        
        // Discovers the Sonos devices (and keeps looking for configured zones that were not found)
        platform.discover(true);

        // Starts the API if requested
        if (platform.config.isApiEnabled) {
            platform.sonosApi = new SonosApi(platform);
        }
    });
}

/**
 * Discovers the Sonos devices and creates the zones of all configured zone names that have not been created yet.
 * Zones are created only once. If a configured zone is not found (e.g. the device did not answer the discovery
 * in time because it was booting), the discovery is repeated until it is found.
 * @param isInitialDiscovery Determines whether this is the discovery on startup, which also cleans up unused accessories.
 */
SonosMultiroomPlatform.prototype.discover = function (isInitialDiscovery) {
    const platform = this;
    const newDevices = [];

    // Discovers the Sonos devices
    platform.isDiscovering = true;
    let discovery;
    try {
        discovery = DeviceDiscovery({ timeout: platform.config.discoveryTimeout });
    } catch (error) {
        platform.log('Error while starting discovery: ' + error.message);
        platform.isDiscovering = false;
        platform.scheduleRediscovery();
        return;
    }
    platform.discovery = discovery;
    discovery.on('error', function (error) {
        if (platform.isShuttingDown || platform.discovery !== discovery) {
            return;
        }
        platform.log('Error during discovery: ' + error.message);
        platform.discovery = null;
        discovery.destroy();
        platform.isDiscovering = false;
        platform.scheduleRediscovery();
    });
    discovery.on('DeviceAvailable', function (sonos) {
        if (platform.isShuttingDown || platform.discovery !== discovery || newDevices.some(function(d) { return d.sonos.host === sonos.host; })) {
            return;
        }

        // A speaker that was still booting may now report a zone group ID
        const knownDevice = platform.devices.find(function(d) { return d.sonos.host === sonos.host; });
        if (knownDevice && (knownDevice.isZoneMaster || platform.zones.some(function(z) { return z.name === knownDevice.zoneName; }))) {
            return;
        }
        if (!knownDevice) {
            platform.log('Device discovered: ' + sonos.host);
        }
        newDevices.push({
            sonos: sonos
        });
    });
    discovery.once('timeout', function () {
        if (platform.isShuttingDown || platform.discovery !== discovery) {
            return;
        }
        platform.discovery = null;
        if (isInitialDiscovery) {
            platform.log('Discovery completed, ' + newDevices.length + ' device(s) found.');
        }

        // Gets the device information
        let promises = [];
        for (let i = 0; i < newDevices.length; i++) {
            const device = newDevices[i];

            // Gets the zone attributes of the device
            promises.push(device.sonos.getZoneAttrs().then(function(zoneAttrs) {
                device.zoneName = zoneAttrs.CurrentZoneName;
            }, function() {
                platform.log('Error while getting zone attributes of ' + device.sonos.host + '.');
            }));

            // Gets the zone group attributes of the zone
            promises.push(device.sonos.zoneGroupTopologyService().GetZoneGroupAttributes().then(function(zoneGroupAttrs) {
                if (typeof zoneGroupAttrs.CurrentZoneGroupID === 'string') {
                    device.isZoneMaster = zoneGroupAttrs.CurrentZoneGroupID !== '';
                }
            }, function() {
                platform.log('Error while getting zone group attributes of ' + device.sonos.host + '.');
            }));

            // Gets the device description
            promises.push(device.sonos.deviceDescription().then(function(deviceDescription) {
                device.manufacturer = deviceDescription.manufacturer;
                device.modelNumber = deviceDescription.modelNumber;
                device.modelName = deviceDescription.modelName;
                device.serialNumber = deviceDescription.serialNum;
                device.softwareVersion = deviceDescription.softwareVersion;
                device.hardwareVersion = deviceDescription.hardwareVersion;

                // Gets the possible inputs
                const services = deviceDescription.serviceList.service;
                if (!Array.isArray(services) || !services.length) {
                    return;
                }
                for (let j = 0; j < services.length; j++) {
                    const input = services[j].serviceId.split(':')[3];
                    if (!input) {
                        return;
                    }
                    if (input === 'AudioIn') {
                        device.audioIn = true;
                    }
                    if (input === 'HTControl') {
                        device.htControl = true;
                    }
                }
                device.hasDeviceDescription = true;
            }).catch(function() {
                platform.log('Error while getting device description of ' + device.sonos.host + '.');
            }));
        }

        // Creates the zone objects
        Promise.all(promises).then(function() {
            if (platform.isShuttingDown) {
                return;
            }

            // Adds the new devices to the list of all devices
            for (let i = 0; i < newDevices.length; i++) {
                const device = newDevices[i];

                // Retries incomplete devices instead of creating zones with unknown capabilities
                if (!device.zoneName || device.isZoneMaster === undefined || !device.hasDeviceDescription) {
                    continue;
                }
                const index = platform.devices.findIndex(function(d) { return d.sonos.host === device.sonos.host; });
                if (index === -1) {
                    platform.devices.push(device);
                } else {
                    platform.devices[index] = device;
                }
            }

            const zoneMasterDevices = platform.devices.filter(function(d) { return d.isZoneMaster; });
            for (let i = 0; i < zoneMasterDevices.length; i++) {
                const zoneMasterDevice = zoneMasterDevices[i];

                // Skips zones that have already been created
                if (platform.zones.some(function(z) { return z.name === zoneMasterDevice.zoneName; })) {
                    continue;
                }

                // Gets the corresponding zone configuration
                const config = platform.config.zones.find(function(z) { return z.name === zoneMasterDevice.zoneName; });
                if (!config) {
                    if (isInitialDiscovery) {
                        platform.log('No configuration provided for zone with name ' + zoneMasterDevice.zoneName + '.');
                    }
                    continue;
                }

                // Creates the zone instance and adds it to the list of all zones
                platform.log('Create zone with name ' + zoneMasterDevice.zoneName + '.');
                platform.zones.push(new SonosZone(platform, zoneMasterDevice, config));
            }

            // Removes the accessories that are not bound to a zone
            if (isInitialDiscovery && platform.devices.length) {
                let unusedAccessories = [];
                let undiscoveredAccessories = platform.accessories.filter(function(a) { return !platform.zones.some(function(z) { return z.name === a.context.name; }); });
                for (let i = 0; i < undiscoveredAccessories.length; i++) {
                    const undiscoveredAccessory = undiscoveredAccessories[i];

                    // In case the discovery hasn't found the Sonos device, its corresponding accessories are not removed if they are present in the configuration
                    // They stay in the list of accessories, so that they are used for the zone once it is discovered
                    const config = platform.config.zones.find(function(z) { return z.name === undiscoveredAccessory.context.name; });
                    if (!config) {
                        platform.log('Removing accessory with name ' + undiscoveredAccessory.context.name + ' and kind ' + undiscoveredAccessory.context.kind + '.');
                        unusedAccessories.push(undiscoveredAccessory);
                        platform.accessories.splice(platform.accessories.indexOf(undiscoveredAccessory), 1);
                    } else {
                        platform.log('No device discovered for accessory with name ' + undiscoveredAccessory.context.name + ' and kind ' + undiscoveredAccessory.context.kind + '.');
                    }
                }
                platform.api.unregisterPlatformAccessories(platform.pluginName, platform.platformName, unusedAccessories);
                platform.log('Initialization completed.');
            }

            // Repeats the discovery if configured zones are still missing
            platform.isDiscovering = false;
            platform.scheduleRediscovery();
        }, function() {
            platform.isDiscovering = false;
            platform.log('Error while initializing plugin.');
            platform.scheduleRediscovery();
        });
    });
}

/**
 * Schedules a new discovery if any configured zone has not been found yet.
 */
SonosMultiroomPlatform.prototype.scheduleRediscovery = function () {
    const platform = this;

    // Checks whether rediscovery is enabled and not already scheduled or running
    if (!platform.config.rediscoveryInterval || platform.rediscoveryTimeout || platform.isDiscovering || platform.isShuttingDown) {
        return;
    }

    // Gets the configured zones that have not been found
    const missingZoneNames = platform.config.zones.map(function(z) { return z.name; }).filter(function(name) { return name && !platform.zones.some(function(z) { return z.name === name; }); });
    if (!missingZoneNames.length) {
        if (platform.loggedMissingZoneNames) {
            platform.log('All configured zones have been found.');
            platform.loggedMissingZoneNames = null;
        }
        return;
    }

    // Logs the missing zones only when they change, so that the log is not flooded
    if (platform.loggedMissingZoneNames !== missingZoneNames.join(', ')) {
        platform.loggedMissingZoneNames = missingZoneNames.join(', ');
        platform.log('Zone(s) not found yet: ' + platform.loggedMissingZoneNames + '. Searching again every ' + Math.round(platform.config.rediscoveryInterval / 1000) + ' seconds.');
    }

    platform.rediscoveryTimeout = setTimeout(function() {
        platform.rediscoveryTimeout = null;
        platform.discover(false);
    }, platform.config.rediscoveryInterval);
}

/**
 * Gets the play state of the group of the specified device.
 * @param device The device.
 * @returns Returns a promise with the play state of the group of the device.
 */
SonosMultiroomPlatform.prototype.getGroupPlayState = function (device) {
    const platform = this;

    // Gets the coordinator based on all groups
    return device.sonos.getAllGroups().then(function(groups) {
        const group = groups.find(function(g) { return g.ZoneGroupMember.some(function(m) { return m.ZoneName === device.zoneName; }); });
        const coordinatorDevice = platform.devices.find(function(d) { return d.sonos.host === group.host; });
        return coordinatorDevice.sonos.getCurrentState().then(function(playState) {
            return playState;
        });
    });
}

/**
 * Gets the coordinator for the group of the specified device.
 * @param device The device.
 * @returns Returns a promise with the group coordinator of the device.
 */
SonosMultiroomPlatform.prototype.getGroupCoordinator = function (device) {
    const platform = this;

    // Gets the coordinator based on all groups
    return device.sonos.getAllGroups().then(function(groups) {
        const group = groups.find(function(g) { return g.ZoneGroupMember.some(function(m) { return m.ZoneName === device.zoneName; }); });
        const coordinatorDevice = platform.devices.find(function(d) { return d.sonos.host === group.host; });
        return coordinatorDevice.sonos;
    });
}

/**
 * Configures a previously cached accessory.
 * @param accessory The cached accessory.
 */
SonosMultiroomPlatform.prototype.configureAccessory = function (accessory) {
    const platform = this;

    // Adds the cached accessory to the list
    platform.accessories.push(accessory);
}

/**
 * Defines the export of the file.
 */
module.exports = SonosMultiroomPlatform;
