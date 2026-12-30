import { STAGE_SHORT } from '../../../api/labels';
import type { GateStage } from '../../../api/types';
import { StatusBadge } from '../../../components/CarbonUI';

export function ProjectStageBadge({ stage }: { stage: GateStage | null }) {
  return stage ? (
    <StatusBadge tone="neutral" label={`${STAGE_SHORT[stage]} (${stage})`} />
  ) : (
    <span className="text-xs text-[#525252]">—</span>
  );
}
