import type { ApexModuleBundle } from './types'
import type { CoreConfig } from '../core/config'

/**
 * Fork extension hook: register custom or company-private modules here.
 * Upstream Apex never modifies this file, avoiding merge conflicts when pulling upstream updates.
 */
export const LOCAL_MODULES: readonly ApexModuleBundle[] = []

/**
 * Fork configuration overrides merged onto CORE_CONFIG in src/core/config.ts.
 * Upstream Apex never modifies this file.
 */
export const LOCAL_CONFIG: Partial<CoreConfig> = {}
