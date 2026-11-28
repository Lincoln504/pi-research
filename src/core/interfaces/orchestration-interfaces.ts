/**
 * Orchestration Service Interfaces
 */

import type { IService } from '../service-registry.ts';
import type { Config } from '../../config.ts';
import type { ResearchPlan, ResearcherConfig } from './planning-interfaces.ts';
import type { QueryResultWithError } from '../../web-research/types.ts';
import type { StoreUrlEntry } from './knowledge-interfaces.ts';

import type { Api, Model } from '@earendil-works/pi-ai';
import type { ExtensionContext, AgentToolResult } from '@earendil-works/pi-coding-agent';
import type { ResearchObserver, HeadlessObserverOptions } from './observer-interfaces.ts';
import type { SteeringMessage } from './steering-interfaces.ts';

/**
 * Options for running a research task
 */
export interface ResearchOptions {
  ctx: ExtensionContext;
  query: string;
  depth?: 0 | 1 | 2 | 3;
  complexity?: 1 | 2 | 3;
  model?: Model<Api>;
  observer?: ResearchObserver | HeadlessObserverOptions;
  onUpdate?: (update: AgentToolResult<unknown>) => void;
  sessionId: string;
  researchId: string;
  config?: Config;
  excludeTools?: string[];
  initialLinks?: string[];
  signal?: AbortSignal;
}

/**
 * Options for running researchers in parallel
 */
export interface RunResearchersOptions {
  plan: { researchers?: ResearcherConfig[] };
  options: {
    sessionId: string;
    researchId: string;
    query: string;
    complexity: 1 | 2 | 3;
    excludeTools?: string[];
    ctx: ExtensionContext;
    model: Model<Api>;
    config?: Config;
    observer?: ResearchObserver;
    initialLinks?: string[];
  };
  currentRound: number;
  signal?: AbortSignal;
}

/**
 * Research Synthesis Service Interface
 */
export interface IResearchSynthesisService extends IService {
  /**
   * Store a researcher report. `digest` is the researcher's coverage digest, passed
   * explicitly in the raw-scrape flow where the "report" is the raw tool results (which
   * carry no embedded digest). When omitted, the digest is split off the report head.
   */
  storeReport(researchId: string, researcherId: string, report: string, digest?: string): void;
  getAllReports(researchId: string): Map<string, string>;
  /** Coverage digest per stored report, derived when a researcher emitted none. */
  getAllDigests(researchId: string): Map<string, string>;
  getReport(researchId: string, id: string): string | undefined;
  getReportsForRound(researchId: string, round: number): Map<string, string>;
  getReportCount(researchId: string): number;
  hasReports(researchId: string): boolean;
  clearReports(researchId?: string): void;
  buildFallbackSynthesis(researchId: string, currentRound?: number): string;
  ensureCitedLinks(researchId: string, result: string): string;
  appendSteeringGuidance(result: string, steeringMessages: SteeringMessage[]): string;
  appendMetadata(result: string, modelId: string): string;
}

/**
 * Research Orchestration Service Interface
 */
export interface IResearchOrchestration extends IService {
  resolveResearchModel(options: ResearchOptions): Promise<Model<Api>>;
  runResearch(options: ResearchOptions, signal?: AbortSignal): Promise<string>;
  cleanupResearchServices(sessionId?: string, researchId?: string, ctx?: unknown, config?: Config, opts?: { skipStoreMaintenance?: boolean }): Promise<void>;
  distributeSearchResults(plan: ResearchPlan, results: QueryResultWithError[], ctx?: unknown): Promise<Map<string, string[]>>;
  runResearchers(options: RunResearchersOptions, researcherLinks?: Map<string, string[]>, storeLinks?: Map<string, StoreUrlEntry[]>, ctx?: unknown): Promise<void>;
  runSearchBurst(queries: string[], config: Config, signal?: AbortSignal, onProgress?: (links: number) => void, ctx?: unknown): Promise<QueryResultWithError[]>;
  storeSynthesisDescriptions(researchId: string, synthesisTexts: readonly string[], round: number, config: Config, ctx?: unknown): Promise<void>;
  // Advisory only — logs infrastructure health; research never aborts on the result.
  checkHealth(round: number, researchId?: string, ctx?: unknown, signal?: AbortSignal): Promise<void>;
}
