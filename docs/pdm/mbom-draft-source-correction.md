# MBOM draft source correction (opt-in, off by default)

Status: local development proposal. The business owner has not approved this path. Keep it off until they decide.

## Problem

Each MBOM revision pins one released EBOM revision. The approved switch creates a new revision, and only from the latest RELEASED MBOM. If a later EBOM is released while the MBOM is still IN_WORK, its owner can compare the two but cannot use the later release. The only approved route is to release the MBOM first and then switch.

With the setting off, the BOM screen explains this route. Nothing else changes.

## Setting

`plm.pdm.bom.draft-source-correction-enabled`, from `PLM_PDM_BOM_DRAFT_SOURCE_CORRECTION_ENABLED`. The default is `false`, and a change needs a restart. `GET .../source-diff` returns the value as `draftCorrectionEnabled`. The field describes the server, not the permission of the reader. The client treats a missing field as off.

## Contract

`POST /pdm/scopes/{scopeId}/boms/{bomId}/draft-source-corrections` with `If-Match` and:

| Field | Rule |
|---|---|
| `mbomRevisionId` | The latest IN_WORK revision that was reviewed |
| `sourceEbomRevisionId` | The release it pins now |
| `targetEbomRevisionId` | An explicit later RELEASED revision of the same EBOM and root part. There is no default target |
| `acknowledgeCorrection` | Must be `true` |
| `acknowledgeLostLinks` | Must be `true` if any link is excluded |

Checks run in this order:

1. 404 for missing or out-of-scope records, 403 for anyone except the editing owner, 409 `STALE_VERSION` for an old scope version. These run under the scope write lock.
2. 409 `INVALID_TRANSITION` if the setting is off.
3. 400 `REQUIRED` if `acknowledgeCorrection` is not `true`.
4. Usage, the stored pin (409 `STALE_VERSION` if it differs) and the same source eligibility checks as the released switch.
5. 409 `STALE_VERSION` if the base is not the latest revision, 409 `INVALID_TRANSITION` if it is not IN_WORK.
6. 400 `REQUIRED` if links would be lost without `acknowledgeLostLinks`.

On success one transaction creates a NEW_ITERATION. It copies manufacturing rows and root and child pins unchanged, pins the target, and keeps only links whose source key, child part, child revision and child BOM revision survive. It records one `MBOM_DRAFT_SOURCE_CORRECTED` audit entry and raises the scope version once. The corrected iteration keeps its rows, pin and links. Nothing is released. Any failure rolls everything back.

`POST .../source-revisions` is unchanged. It still rejects an IN_WORK base with 409 `INVALID_TRANSITION`.

## Local decisions

- A separate endpoint keeps the approved RELEASED-only switch and its request body unchanged.
- A correction is a new iteration, because an existing pin is immutable and the draft has no released revision to revise.
- New and ambiguous source rows are never linked automatically.
- No SQL changes are needed.

## Questions for the business owner

1. May an unreleased MBOM change its source at all, or must every source change start from a released MBOM?
2. Should a correction need a reason or an approval beyond the owner's acknowledgement?

If the answer to the first question is no, remove the endpoint, the setting and `draftCorrectionEnabled`. The blocked explanation can stay.
