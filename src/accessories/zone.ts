import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import type { MasterClimateTarget } from '../neo/controller.js'
import type { HapSetpointBounds } from './heaterCooler.js'
import type { HapAccessoryContext, HapBinding } from './types.js'
import { NEO_PATHS } from '../neo/schemas.js'
import { ClimateMode } from '../neo/types.js'
import {
  clampHapSetpoint,
  configureHapThresholdCharacteristic,
  resolveAllowedHapClimateModes,
  resolveHapHeatBounds,
  toHapClimateTarget,
  toHapCurrentHeaterCoolerState,
} from './heaterCooler.js'
import { runHapControl } from './types.js'

export type ZoneAccessoryContext = Pick<
  HapAccessoryContext,
  'api' | 'log' | 'Service' | 'Characteristic' | 'controller' | 'cfg' | 'serial' | 'capabilities'
>

export class ZoneAccessory implements HapBinding {
  private readonly unsubscribeState: () => void

  private readonly zoneService: Service
  private humidityService: Service | undefined
  /** Switch mode only — HeaterCooler mode already carries CurrentTemperature itself. */
  private temperatureService: Service | undefined
  /** Only present for a wireless zone sensor whose serial resolves to a real battery reading. */
  private batteryService: Service | undefined
  /**
   * Last known-good battery reading. BatteryLevel is a required characteristic once the
   * service exists, but a momentarily-missing peripheral must never fabricate a number —
   * see resolveZoneSensor()/neo/sensors.ts. The service itself is only ever added after a
   * real reading has been seen (see the constructor), so this is populated before first use.
   */
  private lastGoodBattery: number | undefined
  /** Same rule for temperature/humidity — see getCurrentTemperature(). */
  private lastGoodTemp: number | undefined
  private lastGoodHumidity: number | undefined
  /** Climate modes this unit supports; the getter never serves anything outside them. */
  private allowedClimateModes: readonly MasterClimateTarget[] = [
    ClimateMode.AUTO,
    ClimateMode.HEAT,
    ClimateMode.COOL,
  ]

  /** Threshold ranges as declared to HAP; the getters clamp into these. */
  private heatRange: HapSetpointBounds = { min: 10, max: 30 }
  private coolRange: HapSetpointBounds = { min: 20, max: 32 }

  dispose(): void {
    this.unsubscribeState()
  }

  constructor(
    private readonly platform: ZoneAccessoryContext,
    private readonly accessory: PlatformAccessory,
    private readonly zoneIndex: number,
  ) {
    const zi = this.zoneIndex
    const controller = this.platform.controller

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Actron')
      .setCharacteristic(this.platform.Characteristic.Model, `${this.platform.capabilities?.model ?? 'ActronAir Neo'} Zone Controller`)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, `${this.platform.serial}-zone-${zi}`)

    const initialTemp = controller.getZoneTemperature(zi)
    const initialHumidity = controller.getZoneHumidity(zi)
    const sensorInfo = controller.getZoneSensor(zi)
    const initialBattery = sensorInfo.kind === 'wireless'
      ? sensorInfo.batteryPct
      : undefined
    const tempUsable = initialTemp !== undefined
    const humidityUsable = initialHumidity !== undefined
    const batteryUsable = initialBattery !== undefined

    // Seed last-known-good readings from initial state (just like OutdoorTempAccessory) so
    // a reading that goes bad before HomeKit first reads it still keeps its real value, while
    // a cached sensor restored without a usable reading stays undefined and reports No Response
    // until a fresh reading arrives.
    this.lastGoodTemp = initialTemp
    this.lastGoodHumidity = initialHumidity
    this.lastGoodBattery = initialBattery

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      const existingSwitch = this.accessory.getService(this.platform.Service.Switch)
      if (existingSwitch)
        this.accessory.removeService(existingSwitch)

      this.zoneService = this.accessory.getService(this.platform.Service.HeaterCooler)
        || this.accessory.addService(this.platform.Service.HeaterCooler)

      // HeaterCooler already carries CurrentTemperature — a standalone TemperatureSensor
      // would show the same reading twice in the Home app, so it never applies here.
      const existingTempSensor = this.accessory.getService(this.platform.Service.TemperatureSensor)
      if (existingTempSensor)
        this.accessory.removeService(existingTempSensor)
      this.temperatureService = undefined
    }
    else {
      const existingHeaterCooler = this.accessory.getService(this.platform.Service.HeaterCooler)
      if (existingHeaterCooler)
        this.accessory.removeService(existingHeaterCooler)

      this.zoneService = this.accessory.getService(this.platform.Service.Switch)
        || this.accessory.addService(this.platform.Service.Switch)

      // Only add a TemperatureSensor when there is a usable reading, but keep one already
      // cached on the accessory (preserving HomeKit room placement and automations) — it
      // reports No Response until a usable reading arrives.
      const existingTempSensor = this.accessory.getService(this.platform.Service.TemperatureSensor)
      this.temperatureService = tempUsable
        ? (existingTempSensor || this.accessory.addService(this.platform.Service.TemperatureSensor))
        : existingTempSensor
    }

    // Humidity is gated on availability when adding, but an already-cached HumiditySensor is
    // kept (reporting No Response until a usable reading arrives) rather than removed.
    const existingHumidity = this.accessory.getService(this.platform.Service.HumiditySensor)
    this.humidityService = humidityUsable
      ? (existingHumidity || this.accessory.addService(this.platform.Service.HumiditySensor))
      : existingHumidity

    // Battery service: only add for a wireless zone sensor whose serial resolves to a real
    // reading, but keep an already-cached Battery service when the sensor is temporarily
    // absent (e.g. empty battery at restart) and report No Response until a reading arrives.
    const existingBattery = this.accessory.getService(this.platform.Service.Battery)
    this.batteryService = batteryUsable
      ? (existingBattery || this.accessory.addService(this.platform.Service.Battery))
      : existingBattery

    this.zoneService.setCharacteristic(this.platform.Characteristic.Name, accessory.displayName)

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      this.zoneService.getCharacteristic(this.platform.Characteristic.Active)
        .onSet(this.setActiveState.bind(this))
        .onGet(this.getActiveState.bind(this))

      this.zoneService.getCharacteristic(this.platform.Characteristic.CurrentHeaterCoolerState)
        .onGet(this.getCurrentHeaterCoolerState.bind(this))

      // A read-only mirror: zones follow the master's mode and cannot set it. Left writable, the
      // Home app would offer a mode picker whose choice silently did nothing and then reverted.
      // validValues follow the unit's reported modes, as MasterAccessory's do.
      this.allowedClimateModes = resolveAllowedHapClimateModes(this.platform.capabilities?.modes)

      const { Perms } = this.platform.api.hap
      // Seed a legal value inside validValues (also records the current mode so a later switch
      // into FAN holds the real mode rather than falling back to AUTO). Uses the non-throwing
      // resolver so a preserved cached zone still initializes cleanly when RemoteZoneInfo is empty.
      this.zoneService.getCharacteristic(this.platform.Characteristic.TargetHeaterCoolerState)
        .setProps({
          validValues: this.allowedClimateModes.map(mode => toHapClimateTarget(this.platform.Characteristic, mode)),
          perms: [Perms.PAIRED_READ, Perms.NOTIFY],
        })
        .updateValue(this.resolveTargetHeaterCoolerState())
        .onGet(this.getTargetHeaterCoolerState.bind(this))

      this.zoneService.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .onGet(this.getCurrentTemperature.bind(this))

      this.heatRange = resolveHapHeatBounds(controller.getZoneSetpointBounds(zi, 'heat'))
      configureHapThresholdCharacteristic(
        this.zoneService,
        this.platform.Characteristic.HeatingThresholdTemperature,
        this.heatRange,
        this.getHeatingThresholdTemperature.bind(this),
        this.setHeatingThresholdTemperature.bind(this),
        clampHapSetpoint(controller.getZoneHeatSetpoint(zi), this.heatRange),
      )

      this.coolRange = controller.getZoneSetpointBounds(zi, 'cool')
      configureHapThresholdCharacteristic(
        this.zoneService,
        this.platform.Characteristic.CoolingThresholdTemperature,
        this.coolRange,
        this.getCoolingThresholdTemperature.bind(this),
        this.setCoolingThresholdTemperature.bind(this),
        clampHapSetpoint(controller.getZoneCoolSetpoint(zi), this.coolRange),
      )
    }
    else {
      this.zoneService.getCharacteristic(this.platform.Characteristic.On)
        .onSet(this.setEnableState.bind(this))
        .onGet(this.getEnableState.bind(this))

      this.temperatureService?.getCharacteristic(this.platform.Characteristic.CurrentTemperature)
        .onGet(this.getCurrentTemperature.bind(this))
    }

    this.humidityService?.getCharacteristic(this.platform.Characteristic.CurrentRelativeHumidity)
      .onGet(this.getCurrentHumidity.bind(this))

    // Connection-state visibility: a dropped or unreadable sensor should read as inactive
    // in the Home app rather than silently keep serving a stale value. Placed on
    // TemperatureSensor/HumiditySensor (both support the optional StatusActive characteristic)
    // — HeaterCooler does not support it.
    this.temperatureService?.getCharacteristic(this.platform.Characteristic.StatusActive)
      .onGet(this.getTemperatureSensorActive.bind(this))
    this.humidityService?.getCharacteristic(this.platform.Characteristic.StatusActive)
      .onGet(this.getHumiditySensorActive.bind(this))

    this.batteryService?.getCharacteristic(this.platform.Characteristic.BatteryLevel)
      .onGet(this.getBatteryLevel.bind(this))
    this.batteryService?.getCharacteristic(this.platform.Characteristic.ChargingState)
      .onGet(this.getChargingState.bind(this))
    this.batteryService?.getCharacteristic(this.platform.Characteristic.StatusLowBattery)
      .onGet(this.getLowBatteryStatus.bind(this))

    // Single poll loop lives on the platform now; react only to deltas that touch this zone.
    this.unsubscribeState = controller.onStateChange(changed => this.pushCharacteristics(changed))
  }

  private pushCharacteristics(changed: Set<string>): void {
    const zi = this.zoneIndex
    const slotPath = `${NEO_PATHS.zones}[${zi}]`
    const prefix = `${slotPath}.`
    const all = changed.has('*')
    const enabledChanged = changed.has(NEO_PATHS.user.enabledZones)
      || changed.has(`${NEO_PATHS.user.enabledZones}[${zi}]`)
    // getActiveState/getCurrentHeaterCoolerState/getTargetHeaterCoolerState all read these
    // master-level paths — without watching them, e.g. turning the master off leaves every
    // zone tile stale until something zone-specific also happens to change.
    const masterChanged = changed.has(NEO_PATHS.user.isOn)
      || changed.has(NEO_PATHS.user.mode)
      || changed.has(NEO_PATHS.live.compressorMode)
      || changed.has(NEO_PATHS.live.amRunningFan)
    // AirconSystem.Peripherals/.Sensors carry battery/RSSI/connection for every zone's
    // sensor, keyed by serial/designator rather than zone index — not caught by the `prefix`
    // check above, so it needs its own watch. One pass over the set, stopping at the first hit:
    // this runs for every zone on every update, including each temperature tick.
    let mine = all || enabledChanged || masterChanged || changed.has(NEO_PATHS.zones) || changed.has(slotPath)
    if (!mine) {
      for (const p of changed) {
        if (p.startsWith(prefix) || p.startsWith(NEO_PATHS.system.peripherals) || p.startsWith(NEO_PATHS.system.sensors)) {
          mine = true
          break
        }
      }
    }
    if (!mine)
      return

    // Push StatusActive first so it updates even when a sensor has no usable reading yet and
    // its value getter throws HapStatusError(SERVICE_COMMUNICATION_FAILURE).
    this.temperatureService?.updateCharacteristic(this.platform.Characteristic.StatusActive, this.getTemperatureSensorActive())
    this.humidityService?.updateCharacteristic(this.platform.Characteristic.StatusActive, this.getHumiditySensorActive())

    if (this.platform.cfg.zonesAsHeaterCoolers) {
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.Active, () => this.getActiveState())
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.CurrentHeaterCoolerState, () => this.getCurrentHeaterCoolerState())
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.TargetHeaterCoolerState, () => this.getTargetHeaterCoolerState())
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.CurrentTemperature, () => this.getCurrentTemperature())
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.HeatingThresholdTemperature, () => this.getHeatingThresholdTemperature())
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.CoolingThresholdTemperature, () => this.getCoolingThresholdTemperature())
    }
    else {
      this.tryPushCharacteristic(this.zoneService, this.platform.Characteristic.On, () => this.getEnableState())
      this.tryPushCharacteristic(this.temperatureService, this.platform.Characteristic.CurrentTemperature, () => this.getCurrentTemperature())
    }
    this.tryPushCharacteristic(this.humidityService, this.platform.Characteristic.CurrentRelativeHumidity, () => this.getCurrentHumidity())
    this.tryPushCharacteristic(this.batteryService, this.platform.Characteristic.BatteryLevel, () => this.getBatteryLevel())
    this.tryPushCharacteristic(this.batteryService, this.platform.Characteristic.StatusLowBattery, () => this.getLowBatteryStatus())
  }

  private tryPushCharacteristic(
    service: Service | undefined,
    characteristic: Parameters<Service['updateCharacteristic']>[0],
    read: () => CharacteristicValue,
  ): void {
    if (!service)
      return
    try {
      service.updateCharacteristic(characteristic, read())
    }
    catch (error) {
      // No usable reading yet (or zone currently unavailable) — leave HomeKit's onGet to
      // report SERVICE_COMMUNICATION_FAILURE without aborting sibling characteristic pushes.
      if (error instanceof this.platform.api.hap.HapStatusError)
        return
      throw error
    }
  }

  private assertZoneAvailable(): void {
    if (!this.platform.controller.isZoneAvailable(this.zoneIndex))
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  private zoneName(): string {
    return this.platform.controller.getZoneName(this.zoneIndex) ?? this.accessory.displayName
  }

  getEnabled(): boolean {
    return this.platform.controller.isZoneEnabled(this.zoneIndex)
  }

  /**
   * Never fabricated: returns the live or last known-good reading, or throws
   * SERVICE_COMMUNICATION_FAILURE ("No Response") when a cached Battery service has not
   * received a real reading since startup (or when the zone itself is unavailable).
   */
  getBatteryLevel(): CharacteristicValue {
    this.assertZoneAvailable()
    const pct = this.platform.controller.getZoneSensor(this.zoneIndex).batteryPct
    if (pct !== undefined) {
      this.lastGoodBattery = pct
      return pct
    }
    if (this.lastGoodBattery !== undefined)
      return this.lastGoodBattery
    throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  getChargingState(): CharacteristicValue {
    // Ensure the Battery service consistently reports No Response while unavailable or
    // before any battery reading has arrived.
    this.getBatteryLevel()
    return this.platform.Characteristic.ChargingState.NOT_CHARGEABLE
  }

  /**
   * 20% mirrors the threshold this plugin already used before this fix (and iOS's own
   * "Low Battery" notification threshold) — low enough to avoid nuisance alerts on a coin-cell
   * sensor's normal discharge curve, high enough to leave time to notice and replace it.
   */
  getLowBatteryStatus(): CharacteristicValue {
    return (this.getBatteryLevel() as number) < 20
      ? this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
      : this.platform.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
  }

  /**
   * StatusActive on TemperatureSensor: false when the zone is unavailable, the temperature
   * reading is unusable, or the physical sensor is positively known to be disconnected.
   */
  getTemperatureSensorActive(): CharacteristicValue {
    return this.platform.controller.isZoneAvailable(this.zoneIndex)
      && this.platform.controller.getZoneTemperature(this.zoneIndex) !== undefined
      && (this.platform.controller.getZoneSensor(this.zoneIndex).connected ?? true)
  }

  /**
   * StatusActive on HumiditySensor: false when the zone is unavailable, the humidity reading
   * is unusable, or the physical sensor is positively known to be disconnected.
   */
  getHumiditySensorActive(): CharacteristicValue {
    return this.platform.controller.isZoneAvailable(this.zoneIndex)
      && this.platform.controller.getZoneHumidity(this.zoneIndex) !== undefined
      && (this.platform.controller.getZoneSensor(this.zoneIndex).connected ?? true)
  }

  async setEnableState(value: CharacteristicValue): Promise<void> {
    await runHapControl(this.platform, () => this.platform.controller.setZoneEnabled(this.zoneIndex, Boolean(value)))
    this.platform.log.debug(`Set Zone ${this.zoneName()} Enable State -> `, value)
  }

  getEnableState(): CharacteristicValue {
    this.assertZoneAvailable()
    return this.getEnabled()
  }

  /**
   * Filtered through the same plausibility check that gates the service itself — never serves
   * the cloud's 3000 sentinel or a fabricated 0°C. Throws SERVICE_COMMUNICATION_FAILURE when
   * the zone is unavailable or no valid reading has arrived yet.
   */
  getCurrentTemperature(): CharacteristicValue {
    this.assertZoneAvailable()
    const temp = this.platform.controller.getZoneTemperature(this.zoneIndex)
    if (temp !== undefined) {
      this.lastGoodTemp = temp
      return temp
    }
    if (this.lastGoodTemp !== undefined)
      return this.lastGoodTemp
    throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  getCurrentHumidity(): CharacteristicValue {
    this.assertZoneAvailable()
    const humidity = this.platform.controller.getZoneHumidity(this.zoneIndex)
    if (humidity !== undefined) {
      this.lastGoodHumidity = humidity
      return humidity
    }
    if (this.lastGoodHumidity !== undefined)
      return this.lastGoodHumidity
    throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  // HeaterCooler-specific methods — zones follow the master unit and cannot set its mode.
  async setActiveState(value: CharacteristicValue): Promise<void> {
    const enable = value === this.platform.Characteristic.Active.ACTIVE
    await runHapControl(this.platform, () => this.platform.controller.setZoneEnabled(this.zoneIndex, enable))
    this.platform.log.debug(`Set Zone ${this.zoneName()} Active State -> `, value)
  }

  getActiveState(): CharacteristicValue {
    this.assertZoneAvailable()
    return this.platform.controller.isZoneActive(this.zoneIndex)
      ? this.platform.Characteristic.Active.ACTIVE
      : this.platform.Characteristic.Active.INACTIVE
  }

  getCurrentHeaterCoolerState(): CharacteristicValue {
    this.assertZoneAvailable()
    return toHapCurrentHeaterCoolerState(
      this.platform.Characteristic,
      this.platform.controller.getZoneOperatingState(this.zoneIndex),
    )
  }

  private resolveTargetHeaterCoolerState(): CharacteristicValue {
    const { target } = this.platform.controller.resolveMasterClimateTarget(this.allowedClimateModes)
    return toHapClimateTarget(this.platform.Characteristic, target)
  }

  /**
   * Read-only mirror of the master's mode. FAN gets the same treatment MasterAccessory gives it
   * — hold the last heat/cool/auto value — rather than being flattened to AUTO: fan-only is not
   * "auto", and reporting it as such made every zone tile contradict the master's own tile the
   * moment the system went fan-only.
   */
  getTargetHeaterCoolerState(): CharacteristicValue {
    this.assertZoneAvailable()
    return this.resolveTargetHeaterCoolerState()
  }

  getHeatingThresholdTemperature(): CharacteristicValue {
    this.assertZoneAvailable()
    return clampHapSetpoint(this.platform.controller.getZoneHeatSetpoint(this.zoneIndex), this.heatRange)
  }

  async setHeatingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    const target = await runHapControl(
      this.platform,
      () => this.platform.controller.setZoneHeatSetpoint(this.zoneIndex, value as number),
    )
    this.platform.log.debug(`Set Zone ${this.zoneName()} Heating Temperature -> `, target)
  }

  getCoolingThresholdTemperature(): CharacteristicValue {
    this.assertZoneAvailable()
    return clampHapSetpoint(this.platform.controller.getZoneCoolSetpoint(this.zoneIndex), this.coolRange)
  }

  async setCoolingThresholdTemperature(value: CharacteristicValue): Promise<void> {
    const target = await runHapControl(
      this.platform,
      () => this.platform.controller.setZoneCoolSetpoint(this.zoneIndex, value as number),
    )
    this.platform.log.debug(`Set Zone ${this.zoneName()} Cooling Temperature -> `, target)
  }
}
