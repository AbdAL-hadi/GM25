export const submittedStatuses = [
  "submitted", "under_review", "awaiting_customer", "responded", "closed", "cancelled",
] as const;
export type SubmittedStatus = (typeof submittedStatuses)[number];
export type InquiryStatus = "draft" | SubmittedStatus;
