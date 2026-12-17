import type { FocusArea, GuideReviewRecord } from "../types";
export { parseGuideChapters, type GuideChapter } from "../../../src/guide";

export function nextUnreviewedStop(walkthrough: { step: Pick<FocusArea, "id"> }[], activeIndex: number, states: GuideReviewRecord["stepStates"]): string | undefined {
  for (let offset = 1; offset < walkthrough.length; offset++) {
    const { step } = walkthrough[(activeIndex + offset) % walkthrough.length];
    if (!states?.[step.id]?.reviewed) return step.id;
  }
  return undefined;
}
