/**
 * Protocol-neutral descriptor for a discovered ActronAir Neo device, consumed symmetrically
 * by `HapBridge` and `MatterBridge`.
 *
 * Deliberately carries no HAP accessory `category`. It looks like the way to get a proper
 * air-conditioner icon instead of a generic one, but `Accessory.toHAP()` emits only
 * `{ aid, services }` — a bridged accessory's category never reaches HomeKit, which derives
 * the icon from the services instead. Category only travels in the mDNS advertisement of a
 * standalone* accessory (`publishExternalAccessories`, which needs its own pairing). Setting
 * it here would be inert code that reads as a feature.
 */
export interface Discovered {
  id: string
  displayName: string
  kind: 'master' | 'zone' | 'away' | 'quiet' | 'continuousFan' | 'outdoorTemp' | 'afterHours' | 'turbo'
  zoneIndex?: number
  /**
   * When true, bridges only retain and bind an already-cached accessory with this identity
   * rather than registering a new one (e.g. a sensor without a usable reading at startup).
   */
  onlyIfCached?: boolean
}

export interface SyncOptions {
  /**
   * When true (discovery returned no zones), bridges preserve already-cached zone accessories
   * rather than unregistering them so a transient empty zone list never wipes rooms or
   * automations. Preserved zones stay bound and report No Response until zone data arrives.
   */
  preserveCachedZones?: boolean
}
