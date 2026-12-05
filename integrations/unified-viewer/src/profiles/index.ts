import type { System } from '@/config/system-endpoints'
import { codingProfile } from './coding'
import { okbProfile } from './okb'
import type { SystemProfile } from './types'

export type { CanvasProps, RailSection, RailSectionProps, ShellSlotProps, SystemProfile } from './types'

export const PROFILES: Readonly<Record<System, SystemProfile>> = {
  coding: codingProfile,
  okb: okbProfile,
}

export function profileFor(system: System): SystemProfile {
  return PROFILES[system]
}
