import type { System } from '@/config/system-endpoints'
import { codingProfile } from './coding'
import { okbLegacyProfile } from './okb-legacy'
import type { SystemProfile } from './types'

export type { RailSection, RailSectionProps, ShellSlotProps, SystemProfile } from './types'

export const PROFILES: Readonly<Record<System, SystemProfile>> = {
  coding: codingProfile,
  okb: okbLegacyProfile,
}

export function profileFor(system: System): SystemProfile {
  return PROFILES[system]
}
