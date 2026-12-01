import { createHash } from "node:crypto";
import type { Connector, ConnectorContext, ConnectorPullResult, SourceDefinition } from "@/domain/integration/contracts";
import {
  ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE, ATENDEVENDEIA_USAGE_SOURCE_TYPE,
  type AtendeVendeiaCommercialSnapshot, type AtendeVendeiaUsageSnapshot, type AtendeVendeiaQuotaSnapshot,
} from "@/domain/integration/atendevendeia-read-contract";
import { AtendeVendeiaReadTransport, type AtendeVendeiaTransportOptions } from "@/infrastructure/integration/atendevendeia-read-transport";
import { parseAtendeVendeiaCommercial, parseAtendeVendeiaHealth, parseAtendeVendeiaUsage, parseAtendeVendeiaQuota } from "@/infrastructure/integration/atendevendeia-read-parsers";

export class AtendeVendeiaCommercialConnector implements Connector {
  readonly sourceType = ATENDEVENDEIA_COMMERCIAL_SOURCE_TYPE;
  readonly capabilities = ["commercial.snapshot.readonly", "health.signed"] as const;
  private readonly transport: AtendeVendeiaReadTransport;
  constructor(options: AtendeVendeiaTransportOptions = {}) { this.transport = new AtendeVendeiaReadTransport(options); }
  async snapshot(context: ConnectorContext, source: SourceDefinition): Promise<AtendeVendeiaCommercialSnapshot> {
    const result = await this.transport.read(context, source, "commercial", "commercial");
    return parseAtendeVendeiaCommercial(result.data, result.asOf);
  }
  async health(context: ConnectorContext, source: SourceDefinition): Promise<"healthy" | "unavailable"> {
    try {
      const result = await this.transport.read(context, source, "commercial", "health");
      parseAtendeVendeiaHealth(result.data, "commercial");
      return "healthy";
    } catch { return "unavailable"; }
  }
  async pull(context: ConnectorContext, source: SourceDefinition, cursor?: string): Promise<ConnectorPullResult> {
    const snapshot = await this.snapshot(context, source);
    const nextCursor = createHash("sha256").update(JSON.stringify(snapshot.facts.map(f => f.external_id).sort())).digest("hex");
    return { nextCursor, facts: cursor === nextCursor ? [] : snapshot.facts.map(f => ({
      externalId: f.external_id, factType: f.fact_type, payload: { ...f.payload }, sourceTimestamp: new Date(f.source_timestamp),
    })) };
  }
}

export class AtendeVendeiaOperationalUsageConnector implements Connector {
  readonly sourceType = ATENDEVENDEIA_USAGE_SOURCE_TYPE;
  readonly capabilities = ["operational.recorded_usage.readonly", "health.signed"] as const;
  private readonly transport: AtendeVendeiaReadTransport;
  constructor(options: AtendeVendeiaTransportOptions = {}) { this.transport = new AtendeVendeiaReadTransport(options); }
  async quotaSnapshot(context:ConnectorContext,source:SourceDefinition):Promise<AtendeVendeiaQuotaSnapshot>{
    const result=await this.transport.read(context,source,"usage","quota");
    return parseAtendeVendeiaQuota(result.data,result.asOf);
  }
  async snapshot(context: ConnectorContext, source: SourceDefinition): Promise<AtendeVendeiaUsageSnapshot> {
    const result = await this.transport.read(context, source, "usage", "usage");
    return parseAtendeVendeiaUsage(result.data, result.asOf, Number(source.config.windowDays ?? 7));
  }
  async health(context: ConnectorContext, source: SourceDefinition): Promise<"healthy" | "unavailable"> {
    try {
      const result = await this.transport.read(context, source, "usage", "health");
      parseAtendeVendeiaHealth(result.data, "usage");
      return "healthy";
    } catch { return "unavailable"; }
  }
  async pull(context: ConnectorContext, source: SourceDefinition, cursor?: string): Promise<ConnectorPullResult> {
    const snapshot = await this.snapshot(context, source);
    const nextCursor = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    return { nextCursor, facts: cursor === nextCursor ? [] : [{
      externalId: "atendevendeia-operational-usage:" + nextCursor,
      factType: "atendevendeia.operational_usage.snapshot", payload: { ...snapshot }, sourceTimestamp: new Date(snapshot.as_of),
    }] };
  }
}
