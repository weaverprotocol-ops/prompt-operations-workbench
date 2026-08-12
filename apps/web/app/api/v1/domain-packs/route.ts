import {
  createRfpPackMetadata,
  RFP_STAGE_DEFINITIONS,
  RFP_EVIDENCE_ENGINE_PACK_ID,
} from "@pow/domain-packs";
import { type NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Deliberately imports `@pow/domain-packs` here rather than routing through `@pow/application`.
 * ARCHITECTURE.md requires the RFP pack stay conformance-only and keeps RFP concepts out of
 * general POW contracts; this endpoint serves static reference data with no project, storage,
 * or application state involved, so the application layer never learns the pack exists.
 *
 * There is no POST. The pack is a conformance reference, not an instantiable template — unlike
 * a playbook there is no workflow or prompt to copy into a project. Read-only is the honest
 * surface for it.
 */
export function GET(request: NextRequest): NextResponse {
  if (request.nextUrl.searchParams.size !== 0) {
    return NextResponse.json(
      { error: { code: "INVALID_DOMAIN_PACK_REQUEST", message: "The domain pack reference takes no parameters." } },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  const metadata = createRfpPackMetadata();
  return NextResponse.json(
    {
      pack: {
        id: RFP_EVIDENCE_ENGINE_PACK_ID,
        schemaVersion: metadata.schema_version,
        stateNamespaces: metadata.state_namespaces,
        evidenceStatuses: metadata.evidence_statuses,
        releaseRequirements: metadata.release_requirements,
        stages: RFP_STAGE_DEFINITIONS.map((stage) => ({
          id: stage.stage_id,
          name: stage.stage_name,
          description: stage.description,
          gateName: stage.gate_name,
          gateDescription: stage.gate_description,
          gateFailClosed: stage.gate_fail_closed,
        })),
      },
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
