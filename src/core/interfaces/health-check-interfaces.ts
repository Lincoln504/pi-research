/**
 * Health Check Service Interfaces
 */

import type { IService } from '../service-registry.ts';
import type { SystemHealth } from '../../healthcheck/registry.ts';

/**
 * Health check registry interface
 */
export interface IHealthRegistryService extends IService {
  register(name: string, check: (options?: { force?: boolean }) => Promise<{ healthy: boolean; error?: string; diagnostic?: Record<string, unknown> }>, options?: { timeoutMs?: number; critical?: boolean }): void;
  isCritical(componentName: string): boolean;
  runAll(options?: { force?: boolean }): Promise<SystemHealth>;
}