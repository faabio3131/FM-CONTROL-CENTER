export type ConnectorSyncMode = "pull" | "webhook" | "hybrid" | "push";
export type SourceStatus =
  | "configured"
  | "healthy"
  | "degraded"
  | "unavailable";

export interface SourceDefinition {
  readonly id: string;
  readonly tenantId: string;
  readonly productId?: string;
  readonly name: string;
  readonly sourceType: string;
  readonly authoritativeDomain: string;
  readonly status: SourceStatus;
  readonly syncMode: ConnectorSyncMode;
  readonly secretRef?: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly freshnessSeconds?: number;
  readonly mappingVersion: string;
}

export interface NewSourceDefinition {
  readonly productId?: string;
  readonly name: string;
  readonly sourceType: string;
  readonly authoritativeDomain: string;
  readonly syncMode: ConnectorSyncMode;
  readonly secretRef?: string;
  readonly mappingVersion?: string;
  readonly freshnessSeconds?: number;
  readonly config?: Record<string, unknown>;
}

export interface ConnectorFact {
  readonly externalId: string;
  readonly factType: string;
  readonly payload: Record<string, unknown>;
  readonly sourceTimestamp: Date;
}

export interface ConnectorPullResult {
  readonly facts: readonly ConnectorFact[];
  readonly nextCursor?: string;
  readonly rateLimitRemaining?: number;
}

export interface ConnectorContext {
  readonly tenantId: string;
  readonly correlationId: string;
  readonly timeoutMs: number;
}

export interface Connector {
  readonly sourceType: string;
  readonly capabilities: readonly string[];
  health(
    context: ConnectorContext,
    source: SourceDefinition,
  ): Promise<"healthy" | "degraded" | "unavailable">;
  pull?(
    context: ConnectorContext,
    source: SourceDefinition,
    cursor?: string,
  ): Promise<ConnectorPullResult>;
}

export class RetryableConnectorError extends Error {
  constructor(message = "integration.connector_retryable_error") {
    super(message);
    this.name = "RetryableConnectorError";
  }
}

export interface SourceRepository {
  findById(
    tenantId: string,
    sourceId: string,
  ): Promise<SourceDefinition | null>;
  list(tenantId: string): Promise<readonly SourceDefinition[]>;
  create(
    tenantId: string,
    input: NewSourceDefinition,
  ): Promise<SourceDefinition>;
}

export interface SourceStatusWriter {
  updateStatus(
    tenantId: string,
    sourceId: string,
    status: SourceStatus,
  ): Promise<void>;
}

export interface SyncOperationalState {
  readonly lastAttemptAt?: Date;
  readonly lastAttemptStatus?: "running" | "completed" | "failed";
  readonly lastSuccessfulAt?: Date;
  readonly lastSuccessfulCursor?: string;
}

export interface SyncRepository {
  begin(input: {
    tenantId: string;
    sourceId: string;
    idempotencyKey: string;
    correlationId: string;
    cursorBefore?: string;
  }): Promise<{
    id: string;
    state: "started" | "restarted" | "running" | "completed";
  }>;
  complete(input: {
    id: string;
    tenantId: string;
    cursorAfter?: string;
  }): Promise<void>;
  fail(input: {
    id: string;
    tenantId: string;
    errorCode: string;
    errorMessage: string;
  }): Promise<void>;
}

export interface SyncOperationalReader {
  operationalState(
    tenantId: string,
    sourceId: string,
  ): Promise<SyncOperationalState>;
}

/** A complete native read result and the source snapshot that authorized it.
 * Implementations must verify the current binding and insert the entire batch
 * atomically; checking the source outside the write transaction is insufficient. */
export interface BoundCanonicalFactBatch {
  readonly tenantId: string;
  readonly expectedSource: SourceDefinition;
  readonly facts: readonly ConnectorFact[];
  readonly correlationId: string;
}

export interface CanonicalFactRepository {
  ingest(input: {
    tenantId: string;
    productId?: string;
    sourceId: string;
    mappingVersion: string;
    fact: ConnectorFact;
    correlationId: string;
  }): Promise<void | number>;
  /** Required by the native AtendeVendeIA adapters, optional for legacy ones. */
  ingestBoundBatch?(input: BoundCanonicalFactBatch): Promise<number>;
}
