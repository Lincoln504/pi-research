/**
 * Health Check Service Interfaces
 */

import type { IService } from '../service-registry.ts';

/**
 * Per-component health status, as reported by a single check.
 */
export interface HealthCheckStatus {
  component: string;
  healthy: boolean;
  durationMs: number;
  error?: string;
  diagnostic?: Record<string, unknown>;
  timestamp: string;
}

/**
 * Aggregate system health across every registered component.
 */
export interface SystemHealth {
  status: 'healthy' | 'degraded' | 'unhealthy';
  components: HealthCheckStatus[];
  timestamp: string;
}

/**
 * Health check registry interface
 */
export interface IHealthRegistryService extends IService {
  register(name: string, check: (options?: { force?: boolean }) => Promise<{ healthy: boolean; error?: string; diagnostic?: Record<string, unknown> }>, options?: { timeoutMs?: number; critical?: boolean }): void;
  isCritical(componentName: string): boolean;
  runAll(options?: { force?: boolean }): Promise<SystemHealth>;
}